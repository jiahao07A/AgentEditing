-- Run with fuscript -l lua desktop/resolve/isolated-check.lua from the checkout.
-- The tested program has no access to the real Resolve object or file writes.
local function check(mode, expect, expectedMounts)
  local function yes() return true end
  local function constant(n) return function() return n end end
  local log = {}
  local mounts, saves = 0, 0
  local resumed = mode == "resume" or mode == "manual" or mode == "other" or mode:match("^resume%-")
  local many = resumed or mode == "interrupted"
  local direct = mode:match("^direct")
  local countClips = many and 17 or (direct or mode == "plain") and 0 or 2
  local function medium(file)
    return {
      GetMediaPoolItem=constant({GetClipProperty=function(_,key)
        if key=="Alpha mode" then return mode=="direct-alpha" and "None" or "Straight" end
        return file
      end}),
      GetFusionCompCount=constant(mode=="direct-fusion" and 1 or 0),
      GetStart=constant(108000), GetDuration=constant(60), GetLeftOffset=constant(file=="fallback.mov"
        and (mode=="direct-slip" and 1 or mode=="direct-rounding" and 0.000000000001819 or 0) or 0),
      GetClipEnabled=constant(mode ~= "disabled")
    }
  end
  local function candidate(offset, track, n, key)
    local loader = {
      Name="Template", ID="OGrafLoader",
      GetInput=function(_,input)
        if input=="GlobalIn" then return mode=="resume-shift" and 0 or -offset end
        if input=="GlobalOut" then return mode=="resume-trim" and 30 or 239-offset end
        return "Setting:" .. key .. ".ograf"
      end,
      GetData=constant({ Map={ ["Setting:"]=mode=="resume-path" and "other/" or "motion/" } })
    }
    local link = {GetTool=constant(loader)}
    local output = {FindMainInput=constant({GetConnectedOutput=constant(mode~="resume-disconnected" and link)})}
    local prefix = (mode=="resume-inflight" or mode=="resume-interrupt") and 16 or mode=="resume-extra" and 17 or 15
    local count = (mode == "existing" or (resumed and n <= prefix)) and 1 or 0
    local name = count > 0 and ("OGraf " .. n) or "carrier"
    if mode=="resume-renamed" and n==17 then name="my edit" end
    local comp = {
      GetAttrs=constant({COMPN_RenderStart=0, COMPN_RenderEnd=mode=="resume-render" and 22 or 23}),
      FindTool=function(_,which)
        if which=="MediaOut1" then return output end
        return mode == "manual" and {GetInput=constant("changed")} or loader
      end
    }
    return {
      GetTrackTypeAndIndex=constant({"video",mode == "moved" and 2 or track}),
      GetMediaPoolItem=function()
        return {GetClipProperty=constant((mode == "replaced" or (mode == "relinked" and mounts > 0)) and "other" or "carrier")}
      end,
      GetStart=constant(108012), GetDuration=constant(24), GetLeftOffset=constant(offset),
      GetFusionCompCount=function() return count end, GetFusionCompByIndex=constant(comp),
      GetName=function() return name end, SetName=function(_,value) name=value; return true end,
      GetClipEnabled=constant(not ((mode == "resume-disabled" and n==2) or (mode=="resume-last" and n==17))),
      ImportFusionComp=function()
        if (mode=="interrupted" and n==16) or (mode=="resume-interrupt" and n==17) then return nil end
        mounts = mounts + 1
        count = count + 1
        return comp
      end
    }
  end
  local doubled = mode:match("^embedded%-")
  local function sound(i)
    local clip = medium("voice")
    if i==2 and mode=="embedded-slipped" then clip.GetLeftOffset=constant(3) end
    if i==2 and mode=="embedded-disabled" then clip.GetClipEnabled=constant(false) end
    if i==2 and mode=="embedded-near" then clip.GetLeftOffset=constant(2) end
    return clip
  end
  local candidates, plans = {}, {}
  for n=1,countClips do
    local offset = 30 + n*10
    local lane = n + 1
    local short = mode=="short-design" and n==2
    local key = short and "d1-00000000000001" or "d1-00000000000000"
    local duration = short and 100 or mode=="out-of-range" and 60 or 240
    candidates[lane+1] = {candidate(offset, lane+1, n, key)}
    local window = mode=="duplicate" and "2 12 24 40 " or lane .. " 12 24 " .. offset .. " "
    plans[n] = window .. key .. " " .. duration
  end
  local timeline = {
    GetUniqueId=constant("tl"), GetStartFrame=constant(108000), GetEndFrame=constant(108060),
    GetSetting=function(_,k)
      if k == "timelineResolutionWidth" then return mode=="resume-width" and "1280" or "1920" end
      if k == "timelineResolutionHeight" then return "1080" end
      return mode=="fps" and "25" or "30"
    end,
    GetTrackCount=function(_,kind) return kind=="audio" and 2 or countClips+2 end,
    SetTrackLock=yes, GetIsTrackLocked=yes, Export=yes,
    GetIsTrackEnabled=function(_,kind) return not (mode=="resume-muted" and kind=="audio") end,
    GetItemListInTrack=function(_, kind, i)
      if kind == "audio" then
        if doubled then
          if i==2 and mode=="embedded-missing" then return {} end
          return {sound(i)}
        end
        if i == 1 and mode ~= "missing" then return {medium("voice")} end
        if i == 2 and mode == "unexpected" then return {medium("extra")} end
      else
        if i == 2 and mode ~= "lost-mov" then return {medium("fallback.mov")} end
        if i == 1 and mode == "reflow" then return {medium("source")} end
        if i == 1 and mode == "extra" then return {medium("other")} end
        if candidates[i] then return candidates[i] end
      end
      return {}
    end
  }
  local project = {
    GetUniqueId=constant("id"), GetCurrentTimeline=constant(timeline), SetCurrentTimeline=yes, SetSetting=yes,
    GetName=constant(resumed and "project" or "active"), IsRenderingInProgress=constant(mode == "rendering"),
    GetMediaPool=constant({ImportTimelineFromFile=constant(timeline)})
  }
  local active = (resumed or mode == "busy" or mode == "rendering") and project or nil
  local checks = 0
  local manager = {
    GetCurrentProject=function()
      checks = checks + 1
      if mode == "occupied" and checks >= 2 then return project end
      return active
    end,
    CreateProject=function()
      active = mode == "switched" and {GetUniqueId=constant("different")} or project
      return project
    end,
    SaveProject=function() saves=saves+1;return true end
  }
  local fake = {
    GetVersion=constant({21}), Fusion=function() assert(not direct, "fusion-on-direct");return {GetRegAttrs=yes} end, GetProjectManager=constant(manager)
  }
  local env = { AE_RESOLVE_MODE="assemble", AE_DURATION="60", AE_EXPECTED=tostring(countClips), AE_MEDIA="2", AE_FPS="30", AE_WIDTH="1920", AE_HEIGHT="1080" }
  if direct then env.AE_DIRECT="1" end
  if resumed then
    env.AE_RESUME_PROJECT=mode == "other" and "other" or "id"
    env.AE_RESUME_TIMELINE="tl"
    env.AE_ORIGIN=mode=="resume-origin" and "0" or "108000"
    env.AE_LOCKS=mode=="resume-lock" and "0" or "1"
    env.AE_SAVED="15"
    env.AE_MOUNTED="15"
  end
  local files = {
    ["locations.txt"]={"root","project","carrier","motion/"},
    ["clips.tsv"]=plans,
    ["media.tsv"]={(direct and "animation" or "video") .. "\t2\t0\t60\t0\t1\tfallback.mov", "audio\t1\t0\t60\t0\t1\tvoice"},
    ["locks.tsv"]={mode == "badlock" and "audio 5" or "audio 1"}
  }
  if doubled then
    local rows = files["media.tsv"]
    local function audio(track, offset)
      return "audio\t" .. track .. "\t0\t60\t" .. offset .. "\t1\tvoice"
    end
    rows[2] = audio(mode=="embedded-explicit" and 1 or 0, mode=="embedded-near" and 1 or 0)
    if mode~="embedded-extra" then rows[3] = audio(0,0) end
    env.AE_MEDIA=tostring(#rows)
  end
  local function lines(file)
    local i=0
    return function() i=i+1; return files[file][i] end
  end
  local context = {
    math=math, pairs=pairs, assert=assert, pcall=pcall, ipairs=ipairs, table=table, tonumber=tonumber, tostring=tostring,
    Resolve=constant(fake), os={getenv=function(k) return env[k] end},
    io={write=function(line) table.insert(log,line) end, flush=yes, lines=lines,
      open=function(file) return {read=lines(file),close=yes} end}
  }
  local program = assert(loadfile("desktop/resolve/assemble.lua"))
  setfenv(program, context)
  program()
  if mode=="interrupted" then assert(saves==1 and table.concat(log):find("AE|checkpoint|id|tl|15",1,true)) end
  if mode=="resume" then assert(saves==1) end
  if mode=="resume-interrupt" then
    assert(table.concat(log):find("AE|mount|16\n", 1, true), "recovered progress not reported")
  end
  if resumed and mode~="resume" and mode~="resume-inflight" then assert(saves==0 and mounts==0, mode .. " modified") end
  assert(log[#log] == "AE|" .. expect .. "\n" and mounts == expectedMounts, mode .. ": " .. tostring(log[#log]))
end
check("valid", "complete", 2)
check("existing", "error|conflict", 0)
check("replaced", "error|carrier-count", 0)
check("duplicate", "error|ambiguous", 0)
check("rendering", "rendering", 0)
check("busy", "busy", 0)
check("switched", "error|project-changed", 0)
check("occupied", "busy", 0)
check("badlock", "error|lock-track", 0)
check("moved", "error|changed", 0)
check("relinked", "error|changed", 1)
check("missing", "error|media-missing", 0)
check("embedded-equal", "complete", 2)
check("embedded-explicit", "complete", 2)
check("embedded-near", "complete", 2)
check("embedded-missing", "error|media-changed", 0)
check("embedded-extra", "error|media-extra", 0)
check("embedded-slipped", "error|media-changed", 0)
check("embedded-disabled", "error|media-changed", 0)
check("lost-mov", "error|media-missing", 0)
check("unexpected", "error|media-extra", 0)
check("disabled", "error|media-changed", 0)
check("fps", "error|timeline-fps", 0)
check("plain", "complete", 0)
check("direct", "complete", 0)
check("direct-alpha", "error|animation-alpha", 0)
check("direct-fusion", "error|animation-fusion", 0)
check("direct-slip", "error|media-changed", 0)
check("direct-rounding", "complete", 0)
check("interrupted", "error|comp", 15)
check("resume", "complete", 2)
check("manual", "error|loader-path", 0)
check("other", "busy", 0)
check("resume-disabled", "error|changed", 0)
check("resume-last", "error|changed", 0)
check("resume-width", "error|timeline-size", 0)
check("resume-trim", "error|loader-range", 0)
check("resume-path", "error|loader-map", 0)
check("resume-disconnected", "error|loader-output", 0)
check("resume-origin", "error|timeline-origin", 0)
check("resume-lock", "error|lock-changed", 0)
check("resume-muted", "error|track-disabled", 0)
check("resume-shift", "error|loader-range", 0)
check("resume-inflight", "complete", 1)
check("resume-extra", "error|conflict", 0)
check("resume-interrupt", "error|comp", 0)
check("resume-renamed", "error|changed", 0)
check("resume-render", "error|render-range", 0)
check("short-design", "complete", 2)
check("out-of-range", "error|design-window", 0)
print("AE isolated check passed")
