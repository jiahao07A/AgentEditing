// 两个发布包共用。转写服务有时会让下一词提前开始，甚至早于上一词。
// 在副本上将边界限制到连续的帧区间，保留原始词序、索引和完整语音跨度。
function agentWordTimes(words, fps) {
    const frame = ms => Math.round(ms * fps / 1000);
    let out = words;
    for (let i = 1; i < words.length; i++) {
        const prev = out[i - 1], next = words[i];
        if (frame(next.start) >= frame(prev.end) && frame(next.start) > frame(prev.start)) continue;
        if (out === words) out = words.slice();
        const boundary = Math.max(frame(prev.start) + 1, frame(next.start)) * 1000 / fps;
        out[i - 1] = {...prev, end:boundary};
        out[i] = {...next, start:boundary, end:Math.max(prev.end, next.end, boundary + 1000 / fps)};
    }
    return out;
}

function agentNaturalOrder(order, size) {
    return !order?.length || (order.length === size && order.every((idx,i)=>idx===i));
}

// 宿主要求时间线片段至少占一帧，播放窗口允许零帧。
function agentVoiceDuration(item) {
    if (item.durationInFrames !== 1 || !item.transcript?.length) return item.durationInFrames;
    const saved = item.agentVoiceBounds;
    const order = item.transcriptPlayOrder;
    const natural = agentNaturalOrder(order,item.transcript.length);
    const compressed = item.silenceFrames != null || Object.keys(item.gapCapsMs ?? {}).length>0;
    // 删掉所有词仍可能剩下一帧真实尾音，优先使用已记录的窗口。
    if (natural && saved && saved.src===item.src && !saved.complex &&
        saved.at === (item.srcInFrame ?? 0) && (item.deletedWordIdx?.length || compressed))
        return saved.empty ? 0 : 1;
    // 重排及旧工程缺少窗口记录时，避免宿主在无分段时回放原声。
    if (item.deletedWordIdx?.length && (compressed || !natural)) {
        const deleted = new Set(item.deletedWordIdx);
        if (order?.length ? order.every(i=>deleted.has(i)) :
            item.transcript.every((_,i)=>deleted.has(i))) return 0;
    }
    return item.durationInFrames;
}

// 宿主保存的入点是源帧，时长是时间线帧。按累计位置取整，避免每一段都舍入。
function agentSourceWindow(item) {
    const rate=item.playbackRate??1;
    const frames=agentVoiceDuration(item);
    const saved=item.agentVoiceBounds;
    const startFrame=item.srcInFrame??0;
    const bounded=saved!=null && !saved.complex && saved.src===item.src;
    // 右侧拆分片段也保留原终点。手工改过终点时以新窗口为准。
    const exact=bounded && saved.projectedEnd!=null && frames>0 &&
        Math.abs(startFrame+frames*rate-saved.stop)<1e-7;
    const durFrames=exact?Math.max(0,saved.projectedEnd-startFrame):frames*rate;
    return {startFrame,durFrames,rate,bounded,timelineFrames:frames};
}
function agentTimelineParts(parts,offset,window) {
    if(window.rate==null || window.rate===1)return parts;
    let pos=offset;
    for(const part of parts){
        const elapsed=part.fromFrame-offset+part.durFrames;
        // 覆盖整个窗口时沿用宿主帧数，避免拆分后在半帧处再次舍入。
        const full=window.timelineFrames!=null && Math.abs(elapsed-window.durFrames)<1e-7;
        const end=offset+(full?window.timelineFrames:Math.round(elapsed/window.rate));
        const sourceLength=part.durFrames;
        part.fromFrame=pos;
        part.durFrames=end-pos;
        if(part.durFrames>0 && Math.abs(sourceLength-part.durFrames*window.rate)>1e-7)
            part.playbackRate=sourceLength/part.durFrames;
        pos=end;
    }
    return parts.filter(p=>p.durFrames>0);
}

// 原生分段已经处理删词、静音和重排。仅在自然顺序下保留词表之外的首尾音频。
function agentVoiceEdges(parts, words, opts, fps, deleted, offset) {
    if (!words.length || !agentNaturalOrder(opts.playOrder,words.length)) return parts;
    // 右段的词仍使用原片绝对时间。删掉首词时保留前缀供宿主窗口裁掉，
    // 否则会把源入点再扣一次。
    const prefix = Math.round(words[0].start * fps / 1000);
    if (deleted.has(0) && prefix > 0) {
        for (const part of parts) part.fromFrame += prefix;
        parts.unshift({srcStartFrame:0, srcEndFrame:prefix, fromFrame:offset, durFrames:prefix});
    }
    const last = parts[parts.length - 1];
    // 旧工程的压缩窗口没有原片边界，不能推断末词后的素材仍可播放。
    if (opts.window && (opts.window.bounded ||
        (opts.maxGapFrames == null && !Object.keys(opts.gapCapsMs ?? {}).length))) {
        const tail = Math.round(words.at(-1).end * fps / 1000);
        const fromFrame = last ? last.fromFrame + last.durFrames : offset;
        const missing = offset + opts.window.startFrame + opts.window.durFrames - fromFrame;
        if (missing <= 0) return parts;
        if (last?.srcEndFrame === tail) {
            last.durFrames += missing;
            last.srcEndFrame += missing;
        } else if (deleted.has(words.length - 1)) {
            // 末词被删时，未转写的尾音从末词之后单独接回，不能延长上一段。
            parts.push({srcStartFrame:tail, srcEndFrame:tail+missing, fromFrame, durFrames:missing});
        }
    }
    return parts;
}
