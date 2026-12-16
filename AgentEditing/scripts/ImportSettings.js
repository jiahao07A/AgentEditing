// I, L, ni, ri and k belong to the pinned SettingsDialog module.
function AgentImportSettings() {
    const [options,setOptions]=I.useState(agentReadImportOptions);
    const [notice,setNotice]=I.useState('');
    const jsx=L.jsx;
    function save(next) {
        next.videos=Math.min(next.total,next.videos);
        try {
            localStorage.setItem(agentImportKey,JSON.stringify(next));
            setOptions(next);
            setNotice('已保存在本机，下次打开导入窗口时生效。');
        } catch {
            setNotice('无法保存，请检查本地存储权限。');
        }
    }
    function field(key,label,values) {
        return L.jsxs('label',{style:{display:'flex',alignItems:'center',justifyContent:'space-between',gap:12},
            children:[label,jsx('select',{'aria-label':label,value:options[key],
                style:{minWidth:122,background:'var(--cc-inset,#252525)',color:'var(--cc-text,#eee)',border:'1px solid var(--cc-border,#555)',padding:6,borderRadius:5},
                onChange:event=>save({...options,[key]:key==='storage'?event.target.value:Number(event.target.value)}),
                children:values.map(([value,text])=>jsx('option',{value,children:text},value))})]});
    }
    const levels=n=>Array.from({length:n},(_,i)=>[i+1,(i+1)+' 项']);
    const note=text=>jsx('div',{style:{fontSize:12,color:k.textDim,lineHeight:1.6},children:text});
    return L.jsxs('div',{style:ni,children:[
        jsx('b',{children:'素材导入'}),
        L.jsxs('section',{style:{...ri,display:'grid',gap:14},children:[
            field('total','总并发上限',levels(8)),
            field('videos','视频并发上限',levels(Math.min(4,options.total))),
            note('视频占用总名额。相同大小的文件依次处理。导入时若预览卡顿，可先降低视频并发。'),
            agentImportDesktop() && field('storage','默认存储方式',[['auto','优先引用原片'],['reference','仅引用原片'],['copy','复制到工程']]),
            note(agentImportDesktop()?'引用会保留原片位置，请勿移动原片。仅引用模式遇到无法引用的文件会报告失败。':'浏览器上传副本。使用桌面版可直接引用本地文件夹内的原片。'),
            jsx('button',{type:'button',style:{...Ha,justifySelf:'start'},onClick:()=>save({...agentImportDefaults}),children:'恢复导入默认值'}),
            jsx('div',{role:'status',style:{fontSize:12,color:k.textDim},children:notice||'更改自动保存在本机，下次打开导入窗口时生效。'})
        ]})
    ]});
}
