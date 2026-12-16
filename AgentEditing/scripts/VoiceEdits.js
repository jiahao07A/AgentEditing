import {o as agentSegments,a as agentWindow,agentWordTimes,agentNaturalOrder} from "./edit-CgaT6I0C.js";
function agentSimpleVoice(item) {
    return item.kind==="audio" &&
        agentNaturalOrder(item.transcriptPlayOrder,item.transcript.length);
}
function agentSplitWords(item,fps,frame) {
    const split=ve(item,fps,frame,'source');
    if(item.kind!=="audio" || !split)return split;
    // 宿主把跨切点的词分给左段。仅裁短切片副本，恢复该词时不会覆盖右段。
    const words=split.left.transcript, last=words.at(-1);
    const end=frame*1000/fps;
    if(last && last.start<end && last.end>end)
        words[words.length-1]={...last,end};
    return split;
}
// 拆分沿用实际播放分段的倍率。分别记录原片位置和删词后的入点。
function agentSplitWindow(item,left,right,fps) {
    const rate=item.playbackRate??1;
    if(rate===1 || !agentSimpleVoice(item))return;
    const window=agentWindow(item), deleted=new Set(item.deletedWordIdx), opts=N(item);
    const parts=agentSegments(item.transcript,deleted,fps,0,{...opts,window});
    const frame=left.durationInFrames;
    const part=parts.find(p=>frame>=p.fromFrame && frame<p.fromFrame+p.durFrames);
    if(!part)return;
    const source=part.srcStartFrame+(frame-part.fromFrame)*(part.playbackRate??rate);
    const raw=agentSegments(item.transcript,deleted,fps,0,{...opts,window:{...window,rate:1}});
    const match=raw.find(p=>source>=p.srcStartFrame && source<p.srcEndFrame);
    if(!match)return;
    const cut=window.startFrame+match.fromFrame+(source-match.srcStartFrame);
    const saved=item.agentVoiceBounds;
    const valid=saved?.fps===fps && saved.src===item.src && !saved.complex;
    const start=window.startFrame, end=start+window.durFrames;
    const from=valid && start===saved.at?saved.from:raw[0].srcStartFrame;
    const to=valid && Math.abs(start+item.durationInFrames*rate-saved.stop)<1e-7?saved.to:raw.at(-1).srcEndFrame;
    const common={fps,src:item.src,empty:false};
    left.agentVoiceBounds={...common,from,to:source,at:start,stop:start+frame*rate,projectedEnd:cut,
        split:{length:cut-start,frames:frame}};
    right.srcInFrame=cut;
    right.agentVoiceBounds={...common,from:source,to,at:cut,stop:cut+right.durationInFrames*rate,projectedEnd:end,
        split:{length:end-cut,frames:right.durationInFrames}};
}
// ke、N、ve 分别是 v0.2.18 发布包的时长、编辑参数和转写拆分函数。
function agentVoiceWindow(item, deleted, fps, target=item) {
    // 重排时沿用宿主算法。窗口没再被裁剪时，允许回到原片边界。
    if(!agentSimpleVoice(item)) {
        const saved=item.agentVoiceBounds;
        if(saved?.complex && saved.src===item.src && saved.fps===fps &&
           saved.at===(item.srcInFrame??0) && saved.stop===saved.at+item.durationInFrames) {
            if(agentSimpleVoice(target)) {
                // 保存的是原片坐标，直接投影一次，避免重复扣除或补回停顿。
                return projectVoiceWindow(target,deleted,fps,saved.from,saved.to,undefined,saved.split);
            }
            const durationInFrames=ke(target,deleted,fps);
            return {durationInFrames,agentVoiceBounds:{...saved,stop:saved.at+durationInFrames}};
        }
        return {agentVoiceBounds:undefined,durationInFrames:ke(target,deleted,fps)};
    }
    const words=item.transcript, opts=N(item);
    const before=agentSegments(words,new Set(item.deletedWordIdx),fps,0,opts);
    const tail=Math.round(agentWordTimes(words,fps).at(-1).end*fps/1000);
    // 窗口起点若刚好落在删词切口，取右侧第一帧。原片起点保留为零。
    function source(frame) {
        if(!frame)return 0;
        for(const p of before)
            if(frame<p.fromFrame+p.durFrames)return p.srcStartFrame+frame-p.fromFrame;
        const last=before.at(-1);
        return tail+frame-(last?last.fromFrame+last.durFrames:0);
    }
    const start=item.srcInFrame??0;
    const rate=item.playbackRate??1;
    const stop=start+item.durationInFrames*rate;
    // 删词后多个原片位置可能映射到同一帧。只复用仍匹配的边界，
    // 拆分和手动裁剪改变的那一侧按当前窗口重新换算。
    const saved=item.agentVoiceBounds;
    const valid=saved?.fps===fps && saved.src===item.src;
    // 小数倍速拆分后，左右段分别乘再求和会有浮点误差。
    const from=valid && Math.abs(saved.at-start)<1e-7 ? saved.from : source(start);
    const to=valid && Math.abs(saved.stop-stop)<1e-7 ? saved.to : source(stop);
    // 重排只暂时改变播放顺序，恢复时仍需沿用拆分分配的帧数。
    const split=valid && saved.from===from && saved.to===to ? saved.split : undefined;
    if(!agentSimpleVoice(target)) {
        const durationInFrames=ke(target,deleted,fps);
        return {durationInFrames,agentVoiceBounds:{from,to,at:start,
            stop:start+durationInFrames,complex:true,fps,src:item.src,split}};
    }
    return projectVoiceWindow(target,deleted,fps,from,to,tail,split);
}
function projectVoiceWindow(target,deleted,fps,from,to,tail,split) {
    const words=target.transcript, rate=target.playbackRate??1;
    const start=target.srcInFrame??0;
    tail??=Math.round(agentWordTimes(words,fps).at(-1).end*fps/1000);
    const after=agentSegments(words,deleted,fps,0,N(target));
    function project(frame) {
        let length=0;
        for(const p of after) {
            if(frame<=p.srcStartFrame)return length;
            if(frame<p.srcEndFrame)return length+frame-p.srcStartFrame;
            length+=p.durFrames;
        }
        return length+Math.max(0,frame-tail);
    }
    const next=project(from);
    const projectedEnd=project(to);
    const length=(projectedEnd-next)/rate;
    // 拆分时已经分摊了舍入误差。恢复相同的播放长度时保留当时分到的帧数。
    const durationInFrames=split && Math.abs(projectedEnd-next-split.length)<1e-7
        ? split.frames : Math.max(1,Math.round(length));
    // 清除文字剪辑不会撤销拆分。只靠整数时长无法还原小数源帧。
    const agentVoiceBounds=split || deleted.size || target.silenceFrames!=null || Object.keys(target.gapCapsMs??{}).length ? {
        from,to,at:next,stop:next+durationInFrames*rate,projectedEnd,empty:length<=0,fps,src:target.src,split
    } : undefined;
    return {...(next!==start?{srcInFrame:next}:{}),durationInFrames,agentVoiceBounds};
}
