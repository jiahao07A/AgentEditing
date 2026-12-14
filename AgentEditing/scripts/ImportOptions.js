// Shared by the settings and editor bundles. Only preferences are stored here.
const agentImportKey='agentediting.import.v1';
const agentImportDefaults={total:4,videos:2,storage:'auto'};
const agentImportDesktop=()=>typeof globalThis.openChatCutDesktop?.importLocalMedia==='function' &&
    typeof globalThis.openChatCutDesktop?.getPathForFile==='function';
function agentReadImportOptions() {
    let data;
    try { data=JSON.parse(localStorage.getItem(agentImportKey)); } catch {}
    const valid=(n,max)=>Number.isInteger(n) && n>=1 && n<=max;
    const total=valid(data?.total,8)?data.total:agentImportDefaults.total;
    const videos=valid(data?.videos,4)?data.videos:agentImportDefaults.videos;
    const storage=['copy','reference','auto'].includes(data?.storage)?data.storage:'auto';
    return {total,videos:Math.min(total,videos),storage};
}
