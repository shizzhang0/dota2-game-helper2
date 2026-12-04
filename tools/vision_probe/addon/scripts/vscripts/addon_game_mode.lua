-- 直接问游戏的迷雾"这一点看不看得见"，给敌方眼位的视野模型（ui/js/wardvision.js）对标用。
-- 见 tools/vision_probe.py 和 docs/design/wards.md。
--
-- 在 Dota 2 Workshop Tools 里用正式地图跑：
--     dota_launch_custom_game vision_probe dota
-- 工具要带 -condebug 启动，控制台才会落盘到 game/dota/console.log。
--
-- 探测点在 vprobe_list.lua 里（vision_probe.py install --set <轮> 时生成）。开始时先导出全图站着的树和迷雾阻挡点，然后每个探测：
--   1. 先在区域里稀疏地数一遍本来就看得见的格子（应为 0，不为 0 说明有别的视野源混进来）；
--      列表里带 full_base 的再逐格问一遍、按行打印（建筑物视野混进来时，分析时把这些格子剔掉）
--   2. 在 (vx, vy) 放视野源：kind = fow 用 AddFOWViewer（受树和地形阻挡），kind = unit 放一个真单位、把视野设成 r
--   3. 0.3 秒后再稀疏数一遍（看迷雾多久刷新），0.8 秒后逐格问 IsLocationVisible，按行打印
-- 输出：
--   VPROBE BEGIN <探测个数> <IsLocationVisible 的类型> <AddFOWViewer 的类型> <游戏阶段 State_Get()> <轮次>
--   VPROBE TREES <棵数> / VPROBE TREE <x> <y>         全图站着的树（GridNav），和 map.bin 对
--   VPROBE FOWB <x> <y> <z> <minx> <miny> <maxx> <maxy> 每个 ent_fow_blocker_node（迷雾阻挡点）的位置和包围盒
--   VPROBE P <id> <kind> <vx> <vy> <r> <cx> <cy> <half> <step> <队伍>
--   VPROBE B <id> <行号> <0101...>               放视野源之前逐格问（full_base 的探测才有），格式同 R
--   VPROBE UNIT <id> <x> <y> <z> <当前视野>     kind = unit 时，单位实际站的位置
--   VPROBE BASE <id> <可见格数>                  放视野源之前（每 64 码一格）
--   VPROBE EARLY <id> <可见格数>                 放视野源 0.3 秒后（每 64 码一格）
--   VPROBE R <id> <行号> <0101...>               行号 0 = 最上面一行（y 最大），每行从左往右 x 递增，间隔 step
--   VPROBE PT <id> <x> <y> <0/1>                 单独关心的几个点
--   VPROBE END
-- 一帧里问太多次会超时，所以分帧：每次 think 问 ROWS_PER_THINK 行。

local TEAM = DOTA_TEAM_GOODGUYS   -- 探测没写 team 时用哪边的迷雾；离那边的建筑越远越好（建筑自带视野）
local ROWS_PER_THINK = 8
local FOW_DURATION = 2.5          -- 视野源持续多久；下一个探测在它过期之后才开始
local LIST = require("vprobe_list")
local PROBES = LIST.probes

if VProbe == nil then
  VProbe = class({})
end

function Activate()
  GameRules.VProbe = VProbe()
  GameRules.VProbe:Init()
end

local function ground(x, y)
  local p = Vector(x, y, 0)
  p.z = GetGroundHeight(p, nil)
  return p
end

local function vis(team, x, y)
  return IsLocationVisible(team, ground(x, y)) and 1 or 0
end

local function sparseCount(pr)
  local n = 0
  for x = pr.cx - pr.half, pr.cx + pr.half, 64 do
    for y = pr.cy - pr.half, pr.cy + pr.half, 64 do
      n = n + vis(pr.team or TEAM, x, y)
    end
  end
  return n
end

-- 逐行问一遍区域、打印成 tag 行；问完了返回 true。分帧用：self.row 记到第几行
function VProbe:Rows(tag)
  local pr = self.pr
  local n = math.floor(2 * pr.half / pr.step) + 1
  for _ = 1, ROWS_PER_THINK do
    if self.row >= n then break end
    local y = pr.cy + pr.half - self.row * pr.step
    local bits = {}
    for k = 0, n - 1 do
      bits[#bits + 1] = vis(pr.team or TEAM, pr.cx - pr.half + k * pr.step, y)
    end
    print(string.format("VPROBE %s %d %d %s", tag, pr.id, self.row, table.concat(bits)))
    self.row = self.row + 1
  end
  return self.row >= n
end

function VProbe:Init()
  local mode = GameRules:GetGameModeEntity()
  if mode.SetFogOfWarDisabled then mode:SetFogOfWarDisabled(false) end
  self.i = 0
  self.stage = "begin"
  mode:SetThink("Step", self, "vision_probe", 5)
end

function VProbe:Step()
  if self.stage == "begin" then
    print(string.format("VPROBE BEGIN %d %s %s %d %s", #PROBES, type(IsLocationVisible), type(AddFOWViewer),
                        GameRules:State_Get(), LIST.set))
    -- 导出失败（接口没了之类）不影响后面的探测
    local ok, err = pcall(function()
      local trees = GridNav:GetAllTreesAroundPoint(Vector(0, 0, 0), 30000, true)
      print(string.format("VPROBE TREES %d", #trees))
      for _, t in ipairs(trees) do
        local o = t:GetAbsOrigin()
        print(string.format("VPROBE TREE %.1f %.1f", o.x, o.y))
      end
    end)
    if not ok then print("VPROBE TREES 导出失败 " .. tostring(err)) end
    ok, err = pcall(function()
      for _, e in ipairs(Entities:FindAllByClassname("ent_fow_blocker_node")) do
        local o, lo, hi = e:GetAbsOrigin(), e:GetBoundingMins(), e:GetBoundingMaxs()
        print(string.format("VPROBE FOWB %.1f %.1f %.1f %.1f %.1f %.1f %.1f", o.x, o.y, o.z, lo.x, lo.y, hi.x, hi.y))
      end
    end)
    if not ok then print("VPROBE FOWB 导出失败 " .. tostring(err)) end
    self.stage = "next"
    return 0.1
  end

  if self.stage == "next" then
    self.i = self.i + 1
    local pr = PROBES[self.i]
    if pr == nil then
      print("VPROBE END")
      return nil
    end
    self.pr = pr
    print(string.format("VPROBE P %d %s %d %d %d %d %d %d %d %d", pr.id, pr.kind, pr.vx, pr.vy, pr.r, pr.cx, pr.cy, pr.half, pr.step,
                        pr.team or TEAM))
    print(string.format("VPROBE BASE %d %d", pr.id, sparseCount(pr)))
    self.row = 0
    self.stage = pr.full_base and "base" or "place"
    return 0.03
  end

  if self.stage == "base" then
    if not self:Rows("B") then return 0.03 end
    self.stage = "place"
    return 0.03
  end

  if self.stage == "place" then
    local pr = self.pr
    local team = pr.team or TEAM
    local at = ground(pr.vx, pr.vy)
    if pr.kind == "unit" then
      local u = CreateUnitByName(pr.unit, at, false, nil, nil, team)
      if u then
        u:SetDayTimeVisionRange(pr.r)
        u:SetNightTimeVisionRange(pr.r)
        local o = u:GetAbsOrigin()
        print(string.format("VPROBE UNIT %d %d %d %d %d", pr.id, math.floor(o.x + 0.5), math.floor(o.y + 0.5),
                            math.floor(o.z + 0.5), math.floor(u:GetCurrentVisionRange() + 0.5)))
      else
        print(string.format("VPROBE UNIT %d 建不出 %s", pr.id, pr.unit))
      end
      self.unit = u
    else
      AddFOWViewer(team, at, pr.r, FOW_DURATION, true)
    end
    self.stage = "early"
    return 0.3
  end

  if self.stage == "early" then
    print(string.format("VPROBE EARLY %d %d", self.pr.id, sparseCount(self.pr)))
    self.stage = "rows"
    self.row = 0
    return 0.5
  end

  if self.stage == "rows" then
    local pr = self.pr
    if not self:Rows("R") then return 0.03 end
    for _, p in ipairs(pr.pts or {}) do
      print(string.format("VPROBE PT %d %d %d %d", pr.id, p[1], p[2], vis(pr.team or TEAM, p[1], p[2])))
    end
    if self.unit then
      self.unit:RemoveSelf()
      self.unit = nil
    end
    self.stage = "next"
    return FOW_DURATION       -- 等视野源过期，免得混进下一个探测
  end
  return nil
end
