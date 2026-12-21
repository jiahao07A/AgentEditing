export const importTemplate = String.raw`<style>
:host {
  --line:var(--cc-border,#363636); --surface:var(--cc-panel-alt,#212121);
  --panel:var(--cc-panel,#181818); --field:var(--cc-inset,#141414);
  --hover:var(--cc-hover,#2c2c2c); --text:var(--cc-text,#e2e2e2);
  --muted:var(--cc-text-muted,#b0b0b0); --accent:var(--cc-accent,#dc7036);
  color:var(--text);font-size:13px;line-height:1.5;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
main{height:100%;display:flex;flex-direction:column;background:var(--surface);overflow:auto}
header,section,footer,summary,label,.row,button,#types,#info,.field,.actions{display:flex;align-items:center;gap:8px}
header,footer{padding:12px 18px;flex:none}
header{border-bottom:1px solid var(--line)}
h2{font-size:15px;font-weight:600;margin:0 auto 0 0}
svg{flex:none;pointer-events:none}
button,input,select{font:inherit;color:inherit}
select{background:var(--field);border:1px solid var(--line);border-radius:4px;padding:3px}
button,summary,label{cursor:pointer}
button,.field{border:1px solid var(--line);border-radius:5px;min-height:32px;padding:5px 11px}
button{background:var(--hover);justify-content:center;white-space:nowrap;gap:6px}
button:hover:not(:disabled){border-color:var(--cc-border-light,#555);color:var(--cc-text-strong,#fff)}
button:disabled{opacity:.5;cursor:default}
button.plain{background:transparent;border-color:transparent;color:var(--muted);padding:5px}
button.plain:hover:not(:disabled),.row:hover,summary:hover{background:var(--hover)}
button.primary{background:var(--accent);border-color:transparent;color:var(--cc-on-accent,white);font-weight:600;padding-inline:18px}
button.primary:hover:not(:disabled){background:var(--cc-accent-deep,#c45c26);color:var(--cc-on-accent,white)}
button:focus-visible,summary:focus-visible,input:focus-visible,.field:focus-within{outline:2px solid var(--accent);outline-offset:2px}
#sources,#filters,#options{margin:0 18px;flex-wrap:wrap}
#sources{padding:14px 0 12px}
#clear{margin-left:auto}
#target{max-width:52%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#watch{margin:10px 18px 0;flex-wrap:wrap;gap:6px 12px}
#watchRoot{max-width:min(220px,55vw)}
#watchHint{flex:1;min-width:170px}
#sources details summary{color:var(--muted)}
#sources details[open]{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.field{background:var(--field);color:var(--muted);padding:4px 9px;cursor:text;white-space:nowrap}
.field:first-child{flex:1;min-width:150px}
.field input{background:none;border:0;outline:none;color:var(--text);min-width:0;padding:0}
.field input::placeholder{color:var(--muted)}
#query{width:100%}
#max{width:62px;text-align:right}
#types{gap:3px;flex-wrap:wrap}
#types label{position:relative;padding:5px 8px;border-radius:4px;color:var(--muted);border:1px solid transparent}
#types label:has(:checked){color:var(--text);background:var(--hover);border-color:var(--line)}
#types label:has(:focus-visible){outline:2px solid var(--accent)}
#types input{appearance:none;border-radius:50%;background:var(--line);width:7px;height:7px}
#types input:checked{background:var(--accent)}
input[type=checkbox]{margin:0;flex:none;cursor:pointer;accent-color:var(--accent);width:14px;height:14px}
#options{margin-top:14px;background:var(--panel);border:1px solid var(--line);border-radius:5px 5px 0 0;padding:8px 12px;gap:8px 18px;font-size:12px}
#options label:first-child{margin-right:auto}
#tree{margin:0 18px;background:var(--field);border:1px solid var(--line);border-top:none;border-radius:0 0 5px 5px;min-height:152px;flex:1;overflow:auto;scrollbar-width:thin;padding:5px;overflow-wrap:anywhere}
summary,.row{min-height:34px;padding:5px 8px;border-radius:4px;cursor:pointer}
summary::-webkit-details-marker{display:none}
summary svg:first-child{transform:rotate(-90deg)}
details[open]>summary svg:first-child{transform:none}
summary svg,.row svg{color:var(--muted)}
summary svg:nth-of-type(2){color:var(--cc-gold,#e6ac42)}
details>div{padding-left:10px;border-left:1px solid var(--line);margin-left:15px}
.row{padding-left:30px}
summary small,.row small{margin-left:auto;white-space:nowrap;font-variant-numeric:tabular-nums}
summary button.plain,.row button.plain{min-height:24px;padding:3px}
small,#status{font-size:12px;color:var(--muted)}
#empty{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;text-align:center;padding:12px;color:var(--text)}
#empty progress{width:min(240px,80%);height:6px;accent-color:var(--accent);margin:8px 0}
#empty svg{color:var(--muted);margin-bottom:6px}
#tree.drag{outline:2px dashed var(--accent);outline-offset:-5px}
#status{margin:8px 18px 12px;overflow-wrap:anywhere}
footer{border-top:1px solid var(--line);justify-content:space-between;flex-wrap:wrap;gap:10px}
.actions{margin-left:auto;flex-wrap:wrap}
#info{font-variant-numeric:tabular-nums;font-weight:500}
#bar{width:100%;height:6px;appearance:none;border:0;border-radius:4px;overflow:hidden;accent-color:var(--accent)}
#bar::-webkit-progress-bar{background:var(--field)}
#bar::-webkit-progress-value{background:var(--accent)}
#progress{margin:18px;display:grid;gap:9px}
#progress div{display:flex;align-items:center;justify-content:space-between}
#progress strong{font-size:15px}
#progress #limits{justify-content:flex-start;gap:8px 16px;flex-wrap:wrap;color:var(--muted)}
input.limit{width:70px;padding:4px 6px;color:var(--text);background:var(--field);border:1px solid var(--line);border-radius:4px;font-variant-numeric:tabular-nums}
input.limit:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
#limits small{font-size:12px}
#sources[hidden]~#tree{border:1px solid var(--line);border-radius:5px;min-height:85px;padding:12px}
#sources[hidden]~#tree:empty{display:none}
#sources[hidden]~footer{margin-top:auto}
#sources[hidden]~#status{max-height:60px;overflow:auto}
@media(max-width:480px){#sources[hidden]~#status{margin-top:0}}
@media(max-width:720px){
  #types{width:100%}#sources,#filters,#options,#tree{margin-left:12px;margin-right:12px}
  header,footer{padding:10px 12px}#options{gap:8px 12px}
}
@media(max-width:480px){
  #sources button{font-size:12px;padding:4px 7px}#types{justify-content:space-between}
  #types label{padding:4px;gap:4px}#options label:first-child{width:100%}
  .field:first-child{min-width:100%}#max{flex:1;width:80px}
  .field{flex:1}summary,.row{gap:5px}details>div{padding-left:3px;margin-left:6px}
  #info{width:100%}summary small,.row small{white-space:normal;text-align:right}
}
</style>
<main>
  <header><h2>导入素材</h2><small id="target"></small><button class="plain" id="close" aria-label="关闭" title="关闭"></button></header>
  <section id="sources">
    <button id="files">添加文件</button><button id="folder">添加文件夹</button>
    <details><summary>高级设置</summary><label>读取并发<input class="limit" type="number" inputmode="numeric" min="1" step="1" id="scanLimit"></label></details>
    <button class="plain" id="clear">清空列表</button>
    <input hidden type="file" webkitdirectory multiple id="dirs"><input hidden type="file" multiple id="loose">
  </section>
  <section id="filters">
    <label class="field" id="search"><input type="search" id="query" aria-label="搜索素材" placeholder="搜索文件名、路径或后缀"></label>
    <label class="field">单文件 ≤ <input type="number" min="0" step="any" id="max" placeholder="不限" aria-label="单文件大小上限 MB"> MB</label>
    <div id="types" role="group" aria-label="素材类型"></div>
  </section>
  <section id="options">
    <label><input id="all" type="checkbox">全选匹配项</label>
    <label><input id="keep" type="checkbox" checked>保留目录结构</label>
    <label title="保留封面，查看视频画面时再抽帧。取消勾选可恢复导入时自动抽帧。"><input id="onDemand" type="checkbox" checked>按需抽帧</label>
    <label id="storageChoice" hidden>新增素材
      <select id="storage" aria-label="新增素材存储方式">
        <option value="auto">优先引用原片</option>
        <option value="reference">仅引用原片</option>
        <option value="copy">复制到工程</option>
      </select>
    </label>
    <label title="按文件名、大小和修改时间判断"><input id="dedup" type="checkbox" checked>跳过疑似重复</label>
  </section>
  <div id="progress" hidden>
    <div><strong id="stage">正在导入</strong><span id="percent"></span></div>
    <progress id="bar" aria-label="本轮导入进度"></progress>
    <small id="throughput"></small>
    <div id="limits">
      <label>总并发<input class="limit" type="number" inputmode="numeric" min="1" step="1" id="totalLimit"></label>
      <label>视频并发<input class="limit" type="number" inputmode="numeric" min="1" step="1" id="videoLimit"></label>
      <small>回车或移开焦点生效 · 仅限本次 · 高并发可能导致卡顿</small>
    </div>
  </div>
  <div id="tree"></div>
  <section id="watch" hidden>
    <label>持续监听<select id="watchRoot" aria-label="持续监听"></select></label>
    <small id="watchHint"></small>
  </section>
  <div id="status" role="status"></div>
  <footer>
    <span id="info"></span>
    <div class="actions">
      <button id="pause" hidden>暂停</button><button id="stop" hidden>取消导入</button>
      <button id="cancel">取消</button><button class="primary" id="start">开始导入</button>
    </div>
  </footer>
</main>`;
