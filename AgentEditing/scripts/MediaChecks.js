// Injected only in the pinned editor. Rt restores local media; Bt probes other URLs.
function agentMediaSources(doc) {
    const sources=new Map();
    for (const asset of doc.assets) {
        if (asset.kind!=='motion-graphic' && asset.src)
            sources.set(asset.src,asset.sourceRevision??asset.sourceContentHash??'');
    }
    for (const timeline of doc.timelines) for (const item of timeline.items) {
        if (item.src && !sources.has(item.src)) sources.set(item.src,item.sourceRevision??'');
        if (item.denoisedSrc && !sources.has(item.denoisedSrc)) sources.set(item.denoisedSrc,'');
    }
    return sources;
}

function agentMediaChecks({recover,probe,publish,delay=450,clock=Date.now}) {
    const records=new Map(), offline=new Set(), pending=new Set();
    let timer, running=0, stopped=false;
    function change(src,missing) {
        if (offline.has(src)===missing) return;
        if (missing) offline.add(src);
        else offline.delete(src);
        publish(new Set(offline));
    }
    function current(job) {
        return !stopped && records.get(job.src)===job;
    }
    async function check(job) {
        const {src}=job;
        if (src.startsWith('/media/uploads/')) {
            // The native recovery operation already checks availability before restoring.
            const result=await recover([src]).catch(()=>null);
            if (!current(job)) return;
            if (result?.ok?.includes(src)) return true;
        }
        return probe(src);
    }
    function pump() {
        if (stopped || timer!==undefined) return;
        while (running<4 && pending.size) {
            const job=pending.values().next().value;
            pending.delete(job);
            running++;
            job.busy=true;
            check(job).catch(()=>false).then(ok=>{
                if (!current(job)) return;
                job.busy=false;
                if (!ok && job.retryOnline) {
                    job.retryOnline=false;
                    pending.add(job);
                    return;
                }
                job.retryOnline=false;
                job.due=clock()+(ok?60000:5000);
                change(job.src,!ok);
            }).finally(()=>{running--;pump()});
        }
    }
    function schedule() {
        clearTimeout(timer);
        timer=setTimeout(()=>{timer=undefined;refresh()},delay);
    }
    function refresh() {
        if (stopped) return;
        const now=clock();
        for (const job of records.values()) if (!job.busy && job.due<=now) pending.add(job);
        pump();
    }
    function online() {
        // A short outage may end before the negative cache expires, or while
        // an old request is still failing. Retry failures once on reconnection.
        for (const job of records.values()) {
            if (job.busy) job.retryOnline=true;
            else if (offline.has(job.src)) job.due=0;
        }
        refresh();
    }
    function sync(sources) {
        if (stopped) return;
        let changed=false;
        for (const [src,job] of records) {
            if (sources.has(src) && sources.get(src)===job.revision) continue;
            changed=true;
            pending.delete(job);
            records.delete(src);
            change(src,false);
        }
        for (const [src,revision] of sources) {
            if (records.has(src)) continue;
            records.set(src,{src,revision,due:0});
            changed=true;
        }
        if (changed) schedule();
    }
    function mark(src) {
        const old=records.get(src);
        if (!old || stopped) return;
        // Repeated playback failures must not invalidate a scheduled or running
        // recovery, or restart its debounce window indefinitely.
        if (offline.has(src) && (old.busy || old.due===0 || old.due>clock())) return;
        pending.delete(old);
        records.set(src,{src,revision:old.revision,due:0});
        change(src,true);
        schedule();
    }
    function stop() {
        stopped=true;
        clearTimeout(timer);
        pending.clear();
        records.clear();
    }
    return {sync,refresh,online,mark,stop};
}

function agentOfflineMedia(doc,projectId) {
    const [offlineSrcs,setOffline]=Y.useState(()=>new Set());
    const offlineSrcsRef=Y.useRef(offlineSrcs), manager=Y.useRef(null);
    offlineSrcsRef.current=offlineSrcs;
    Y.useEffect(()=>{
        const checks=agentMediaChecks({recover:Rt,probe:Bt,publish:setOffline});
        manager.current=checks;
        setOffline(previous=>previous.size?new Set():previous);
        window.addEventListener('focus',checks.refresh);
        window.addEventListener('online',checks.online);
        return ()=>{
            window.removeEventListener('focus',checks.refresh);
            window.removeEventListener('online',checks.online);
            checks.stop();
            manager.current=null;
        };
    },[projectId]);
    Y.useEffect(()=>{
        manager.current.sync(agentMediaSources(doc));
    },[projectId,doc.assets,doc.timelines]);
    return {
        offlineSrcs,offlineSrcsRef,
        offlineAssetIds:Y.useMemo(()=>new Set(doc.assets.filter(a=>offlineSrcs.has(a.src)).map(a=>a.id)),[doc.assets,offlineSrcs]),
        markOffline:Y.useCallback(src=>manager.current?.mark(src),[])
    };
}
