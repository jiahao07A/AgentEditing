-- Fixed local program. Package data is parsed as values, never evaluated.
local function emit(event)
  io.write("AE|" .. event .. "\n")
  io.flush()
end

local function path(value)
  return (value or ""):gsub("\\", "/"):lower()
end

local function readPlan()
  local input = assert(io.open("locations.txt", "rb"), "locations")
  local work = assert(input:read("*l"))
  local name = assert(input:read("*l"))
  local carrier = path(assert(input:read("*l")))
  local motion = path(assert(input:read("*l")))
  input:close()
  local specs, locks, media = {}, {}, {}
  local carrierLast = 0
  for line in io.lines("clips.tsv") do
    local lane, first, length, offset, key, duration = line:match("^(%d+)%s+(%d+)%s+(%d+)%s+(%d+)%s+(d1%-%w+)%s+(%d+)$")
    assert(key and #key == 17, "plan")
    assert(tonumber(offset) + tonumber(length) <= tonumber(duration), "design-window")
    carrierLast = math.max(carrierLast, tonumber(duration)-1)
    table.insert(specs, {track=tonumber(lane)+1, first=tonumber(first), length=tonumber(length),
      offset=tonumber(offset), key=key, motion=motion})
  end
  -- writeCarrier uses the longest design for every clip, even shorter templates.
  for _, spec in ipairs(specs) do spec.carrierLast = carrierLast end
  for line in io.lines("locks.tsv") do
    local kind, index = line:match("^(%a+)%s+(%d+)$")
    assert(kind == "audio" or kind == "video", "lock-plan")
    table.insert(locks, {kind, tonumber(index)})
  end
  for line in io.lines("media.tsv") do
    local kind, track, first, length, offset, enabled, file =
      line:match("^(%a+)\t(%d+)\t(%d+)\t(%d+)\t([%d%.]+)\t([01])\t(.+)$")
    local animation = kind=="animation"
    assert((kind=="audio" or kind=="video" or animation) and tonumber(offset), "media-plan")
    table.insert(media, {kind=animation and "video" or kind, animation=animation, track=tonumber(track), first=tonumber(first), length=tonumber(length),
      offset=tonumber(offset), enabled=enabled=="1", file=path(file)})
  end
  assert(#specs == tonumber(os.getenv("AE_EXPECTED")) and #media == tonumber(os.getenv("AE_MEDIA")), "count")
  return work, name, carrier, specs, locks, media
end

local function windowKey(track, first, length, offset)
  return table.concat({track, first, length, offset}, ":")
end

local function sameMediaWindow(item, entry)
  local clip = entry.clip
  return math.abs(clip:GetDuration(true)-item.length) <= (item.kind=="audio" and 1 or 0)
    -- Resolve can return 3909.0000000000005 for a frame-aligned MOV.
    and math.abs(clip:GetLeftOffset(true)-item.offset) <= (item.animation and 0.000001 or 1)
    and clip:GetClipEnabled()==item.enabled
end

-- Embedded sound has no assigned lane. Two stacked uses of the same video
-- can produce identical sound clips. Match each once, moving an earlier match
-- only when the one-frame tolerance leaves a later clip no other choice.
local function assignEmbedded(item, bucket, seen)
  for _, entry in ipairs(bucket) do
    if not entry.used and not entry.embedded and sameMediaWindow(item, entry) then
      entry.embedded = item
      return true
    end
  end
  for _, entry in ipairs(bucket) do
    if entry.embedded and not seen[entry] and sameMediaWindow(item, entry) then
      seen[entry] = true
      if assignEmbedded(entry.embedded, bucket, seen) then
        entry.embedded = item
        return true
      end
    end
  end
  return false
end

-- Read each imported item once per pass. Only sound embedded in video is
-- allowed to move to another audio lane. A muted source must not add sound.
local function readTimeline(timeline, origin, carrier, specs, media)
  local candidates, ordinary, count = {}, {}, 0
  for _, kind in ipairs({"video","audio"}) do
    for i = 1, timeline:GetTrackCount(kind) do
      local items = assert(timeline:GetItemListInTrack(kind, i), "track-unavailable")
      if #items>0 then assert(timeline:GetIsTrackEnabled(kind,i), "track-disabled") end
      for _, clip in ipairs(items) do
        local asset = clip:GetMediaPoolItem()
        local file = asset and path(asset:GetClipProperty("File Path"))
        local first = clip:GetStart() - origin
        if kind=="video" and file==carrier then
          assert(clip:GetClipEnabled(), "changed")
          local key = windowKey(i, first, clip:GetDuration(), clip:GetLeftOffset())
          assert(not candidates[key], "ambiguous")
          candidates[key] = clip
          count = count+1
        elseif file and file~="" then
          local key = kind .. "|" .. first .. "|" .. file
          ordinary[key] = ordinary[key] or {}
          table.insert(ordinary[key], {clip=clip, track=i})
        else
          -- The primary gap has no MediaPoolItem. Real offline items cannot
          -- stand in for a file-backed entry in the plan.
          assert(not asset and kind=="video" and i==1, "offline-media")
        end
      end
    end
  end
  assert(count == #specs, "carrier-count")
  for _, spec in ipairs(specs) do
    local key = windowKey(spec.track, spec.first, spec.length, spec.offset)
    assert(candidates[key] ~= false, "ambiguous")
    spec.clip = assert(candidates[key], "conflict")
    candidates[key] = false
  end
  local embedded = {}
  for _, item in ipairs(media) do
    local bucket = ordinary[item.kind .. "|" .. item.first .. "|" .. item.file]
    assert(bucket and #bucket>0, "media-missing")
    if item.kind=="audio" and item.track==0 then
      table.insert(embedded, {item=item, bucket=bucket})
    else
      local found
      for _, entry in ipairs(bucket) do
        if not entry.used and entry.track==item.track and sameMediaWindow(item, entry) then
          assert(not found, "media-ambiguous")
          found = entry
        end
      end
      assert(found, "media-changed")
      if item.animation then
        assert(found.clip:GetFusionCompCount()==0, "animation-fusion")
        assert(found.clip:GetMediaPoolItem():GetClipProperty("Alpha mode")=="Straight", "animation-alpha")
      end
      found.used = true
    end
  end
  for _, sound in ipairs(embedded) do
    assert(assignEmbedded(sound.item, sound.bucket, {}), "media-changed")
  end
  for _, bucket in pairs(ordinary) do
    for _, entry in ipairs(bucket) do assert(entry.used or entry.embedded, "media-extra") end
  end
end

local function verifyMount(spec, i)
  local clip = spec.clip
  assert(clip:GetFusionCompCount()==1 and clip:GetName()=="OGraf " .. i, "changed")
  local comp = assert(clip:GetFusionCompByIndex(1), "comp")
  local loader = assert(comp:FindTool("Template"), "loader")
  assert(loader:GetInput("TemplatePath")=="Setting:" .. spec.key .. ".ograf", "loader-path")
  local custom = loader:GetData("Path")
  assert(custom and custom.Map and path(custom.Map["Setting:"])==spec.motion, "loader-map")
  -- Resolve translates the entire Fusion range by the carrier's source trim.
  local first = tonumber(loader:GetInput("GlobalIn"))
  assert(first==-spec.offset and tonumber(loader:GetInput("GlobalOut"))==first+spec.carrierLast, "loader-range")
  local attrs = assert(comp:GetAttrs(), "render-range")
  assert(attrs.COMPN_RenderStart==0 and attrs.COMPN_RenderEnd==spec.length-1, "render-range")
  local output = comp:FindTool("MediaOut1")
  local input = output and output:FindMainInput(1)
  local connected = input and input:GetConnectedOutput()
  local source = connected and connected:GetTool()
  assert(source and source.Name=="Template" and source.ID=="OGrafLoader", "loader-output")
end

local function run()
  local app = Resolve()
  if not app then return emit("offline") end
  local version = app:GetVersion()
  if not version or version[1] < 21 then return emit("unsupported") end
  if os.getenv("AE_DIRECT")~="1" then
    local fusion = app:Fusion()
    if not fusion or not fusion:GetRegAttrs("OGrafLoader") then return emit("unsupported") end
  end
  local manager = assert(app:GetProjectManager(), "manager")
  local resume = os.getenv("AE_RESUME_PROJECT")
  local function occupied()
    local current = manager:GetCurrentProject()
    if not current then return resume and "busy" or nil end
    if current:IsRenderingInProgress() then return "rendering" end
    if resume then
      local active = current:GetCurrentTimeline()
      if current:GetUniqueId()~=resume or not active or active:GetUniqueId()~=os.getenv("AE_RESUME_TIMELINE") then
        return "busy"
      end
      return nil
    end
    if current:GetName() ~= "Untitled Project" or current:GetTimelineCount() ~= 0
      or current:GetCurrentTimeline() or app:GetCurrentPage() then return "busy" end
    local folder = current:GetMediaPool():GetRootFolder()
    if #folder:GetClipList() > 0 or #folder:GetSubFolderList() > 0 then return "busy" end
  end
  local state = occupied()
  if state then return emit(state) end
  if os.getenv("AE_RESOLVE_MODE") ~= "assemble" then return emit("ready") end
  local work, projectName, carrier, specs, locks, media = readPlan()
  state = occupied()
  if state then return emit(state) end
  local project, timeline
  if resume then
    project = assert(manager:GetCurrentProject(), "project-changed")
    assert(project:GetUniqueId()==resume and project:GetName()==projectName, "project-changed")
    timeline = assert(project:GetCurrentTimeline(), "timeline-changed")
    assert(timeline:GetUniqueId()==os.getenv("AE_RESUME_TIMELINE"), "timeline-changed")
  else
    project = assert(manager:CreateProject(projectName), "create")
    emit("created")
  end
  local projectId = assert(project:GetUniqueId())
  local function guard()
    local active = manager:GetCurrentProject()
    assert(active and active:GetUniqueId() == projectId and not active:IsRenderingInProgress(), "project-changed")
  end
  guard()
  if not resume then
    assert(project:SetSetting("timelineFrameRate", os.getenv("AE_FPS")), "fps")
    guard()
    assert(project:SetSetting("timelineResolutionWidth", os.getenv("AE_WIDTH")), "width")
    guard()
    assert(project:SetSetting("timelineResolutionHeight", os.getenv("AE_HEIGHT")), "height")
    guard()
    emit("import")
    timeline = assert(project:GetMediaPool():ImportTimelineFromFile(work .. "/import.fcpxml",
      { importSourceClips = true }), "xml")
    guard()
    assert(project:SetCurrentTimeline(timeline), "select")
  end
  local timelineId = assert(timeline:GetUniqueId())
  local origin = timeline:GetStartFrame()
  if resume then assert(origin==tonumber(os.getenv("AE_ORIGIN")), "timeline-origin") end
  local function activeTimeline()
    guard()
    local active = project:GetCurrentTimeline()
    assert(active and active:GetUniqueId() == timelineId, "timeline-changed")
  end
  local function verifyTimeline()
    activeTimeline()
    assert(timeline:GetStartFrame()==origin and timeline:GetEndFrame()-origin==tonumber(os.getenv("AE_DURATION")), "duration")
    local fps = tonumber(timeline:GetSetting("timelineFrameRate"))
    assert(fps and math.abs(fps-tonumber(os.getenv("AE_FPS")))<0.005, "timeline-fps")
    assert(tonumber(timeline:GetSetting("timelineResolutionWidth"))==tonumber(os.getenv("AE_WIDTH"))
      and tonumber(timeline:GetSetting("timelineResolutionHeight"))==tonumber(os.getenv("AE_HEIGHT")), "timeline-size")
    readTimeline(timeline, origin, carrier, specs, media)
  end
  local function lockState()
    local flags = {}
    for _, lock in ipairs(locks) do
      assert(lock[2] > 0 and lock[2] <= timeline:GetTrackCount(lock[1]), "lock-track")
      local locked = timeline:GetIsTrackLocked(lock[1],lock[2])
      assert(locked~=nil, "lock-track")
      table.insert(flags,locked and "1" or "0")
    end
    return table.concat(flags)
  end
  local function checkpoint(n)
    emit(table.concat({"checkpoint",projectId,timelineId,n,origin,lockState()}, "|"))
  end
  verifyTimeline()
  local saved = resume and tonumber(os.getenv("AE_SAVED")) or 0
  local mounted = resume and tonumber(os.getenv("AE_MOUNTED")) or 0
  assert(saved and mounted and 0<=saved and saved<=mounted and mounted<=#specs, "checkpoint")
  local carrierName = carrier:match("[^/]+$")
  local prefix = 0
  for i, spec in ipairs(specs) do
    if spec.clip:GetFusionCompCount()>0 then
      -- ImportFusionComp and SetName can finish before the matching mount
      -- event reaches the bridge. Only one serial in-flight item is possible.
      assert(resume and i<=mounted+1 and prefix==i-1, "conflict")
      verifyMount(spec,i)
      prefix = i
    else
      assert(spec.clip:GetName()==carrierName, "changed")
    end
  end
  assert(prefix>=saved, "checkpoint")
  local initialLocks = lockState()
  if resume then assert(initialLocks==(os.getenv("AE_LOCKS") or ""), "lock-changed")
  else checkpoint(0) end
  -- Advance the bridge before another import can be interrupted.
  if prefix > mounted then emit("mount|" .. prefix) end
  for i=prefix+1,#specs do
    activeTimeline()
    local spec = specs[i]
    local clip = spec.clip
    local asset = clip:GetMediaPoolItem()
    local track = clip:GetTrackTypeAndIndex()
    assert(asset and path(asset:GetClipProperty("File Path"))==carrier and track
      and track[1]=="video" and track[2]==spec.track and clip:GetStart()-origin==spec.first
      and clip:GetDuration()==spec.length and clip:GetLeftOffset()==spec.offset
      and clip:GetClipEnabled() and clip:GetFusionCompCount()==0 and clip:GetName()==carrierName, "changed")
    assert(clip:ImportFusionComp(work .. "/" .. spec.key .. ".comp"), "comp")
    activeTimeline()
    assert(clip:GetName()==carrierName, "changed")
    assert(clip:SetName("OGraf " .. i), "name")
    verifyMount(spec,i)
    emit("mount|" .. i)
    if i % 15 == 0 then
      assert(initialLocks==lockState(), "lock-changed")
      activeTimeline()
      assert(manager:SaveProject(), "save")
      checkpoint(i)
    end
  end
  emit("verify")
  verifyTimeline()
  for i, spec in ipairs(specs) do
    assert(spec.clip:GetClipEnabled(), "changed")
    verifyMount(spec,i)
  end
  assert(initialLocks==lockState(), "lock-changed")
  for _, lock in ipairs(locks) do
    activeTimeline()
    if not timeline:GetIsTrackLocked(lock[1],lock[2]) then
      assert(timeline:SetTrackLock(lock[1],lock[2],true) and timeline:GetIsTrackLocked(lock[1],lock[2]), "lock")
    end
  end
  activeTimeline()
  assert(manager:SaveProject(), "save")
  checkpoint(#specs)
  activeTimeline()
  if not timeline:Export(work .. "/timeline.drt", app.EXPORT_DRT) then emit("drt-failed") end
  emit("complete")
end

local ok, errorText = pcall(run)
if not ok then emit("error|" .. (tostring(errorText):match(": ([a-z%-]+)$") or "script")) end
