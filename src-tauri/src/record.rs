use flate2::write::GzEncoder;
use flate2::Compression;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::Manager;

use crate::log::Level;
use crate::logf;

/// 对局录制。全量保真不裁字段——录制的价值就在于事后能查任何东西。
/// 实测 11 分钟正常局原始 37MB，gzip 后约 4MB。
///
/// **录制器是全局的，不再是 GSI 线程的局部变量**（2026-09-16）。原先它活在那条线程里，
/// 而处理开关的 `refresh()` 只在 `n % 100 == 0` 时被调用——也就是**只有 Dota 在推包
/// 时才会跑**。于是开关在没开游戏时完全失灵：勾上不建文件，取消勾选也停不掉；
/// 更糟的是 `finish()` 只在"从开变关"那条路径上调用，托盘退出、Dota 关掉、GSI 断流
/// 都不收尾，不足 50 包的那一局整个消失且毫无提示。
/// 挪到全局之后，设置、退出、断流三条路都能够到它。详见 design/overlay.md。
struct Recorder {
    enabled: bool,
    /// 建文件 / 写入 / flush 失败后置真，避免用户修改其他无关设置时被 `refresh()` 静默重启刷错；
    /// 仅在用户显式关闭录制开关（`want == false`）后清除。
    halted: bool,
    /// 单调递增的文件时间戳，防止同一秒内连续开新文件撞名覆盖（同时保持 `raw_<纯数字>` 命名不变）
    last_ts: u64,
    sink: Option<GzEncoder<std::fs::File>>,
    since_flush: u32,
    /// 当前文件属于哪一局。换局就收尾，下一包懒建新文件。
    match_id: Option<String>,
    /// 这一局第一次进入 POST_GAME 的 unix 秒。过了 `POST_TAIL_SECS` 就收尾，见 `write`。
    ended_at: Option<u64>,
    /// 因比赛结束而收尾的那一局。它后面还会推结算期间的 POST_GAME 包，
    /// 这些包不能再懒建出一个新文件——否则每局都多一个只有结算包的碎片。
    sealed: Option<String>,
    /// 上一次因为"不是标准地图"跳过的是哪一局（matchid、地图名、自定义游戏名拼起来），日志每局只记一次
    skipped: Option<String>,
}

/// 每多少包 flush 一次。gzip 把数据缓存在内存里，只有 finish/flush 才落盘；
/// 而进程被杀时析构不会执行，不定期 flush 就整段全丢。
/// 真实 GSI 约 10 包/秒，50 包 ≈ 5 秒，最坏只丢这么多。
const FLUSH_EVERY: u32 = 50;

/// 多久没收到包就给当前文件收尾。Dota 在主菜单里照样推包，所以这条实际只在
/// **游戏整个关掉**时触发——它解决的是"收尾"，不是"按对局分文件"（那条要靠 matchid）。
///
/// **必须长过 GSI 的心跳（`gsicfg.rs` 里的 30 秒）。** 暂停、回放放完停在结束画面时
/// GSI 只剩心跳；原先的 20 秒会在每两次心跳之间封口一次，暂停就把一局切成两段，
/// 回放不关就每 30 秒冒一个 1 包的空文件。40 与前端暂停时的断流阈值同理。
const IDLE_SECS: u64 = 40;

/// **比赛结束后再录多久就收尾**（2026-10-09）。遗迹倒下、`map.game_state` 变成
/// `DOTA_GAMERULES_STATE_POST_GAME`（同一包 `win_team` 从 none 变成 radiant / dire）之后，
/// 对账要的只是结束那一刻的几包——官方净资产、胜方。之后结算画面挂着、GSI 照推，
/// 回放里甚至还在继续加钱（9035205154 结束后十几包从 9017 涨到 9069），全是噪声；
/// 而且原先要等回到主菜单才收尾。留 10 秒（约 5 包）足够把结束那一刻录全。
const POST_TAIL_SECS: u64 = 10;

static REC: Mutex<Option<Recorder>> = Mutex::new(None);
/// 最后一次写入的 unix 秒。看门狗靠它判断断流；0 表示还没写过任何东西。
static LAST_WRITE: AtomicU64 = AtomicU64::new(0);
/// 当前正在写的那个文件（看门狗查"文件被删"、收尾改名时用）。
static CURRENT: Mutex<Option<std::path::PathBuf>> = Mutex::new(None);

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("records"))
}

/// 录制文件列表。只认自己写出来的那个后缀，别把用户放进去的东西也算上、更别删掉。
fn files(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    let Some(d) = dir(app) else { return vec![] };
    let Ok(rd) = std::fs::read_dir(d) else { return vec![] };
    rd.filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("raw_") && n.ends_with(".jsonl.gz"))
        })
        .collect()
}

/// 主菜单的包：没有 `map`，`player` 是空对象、或者只说自己在主菜单（`activity: "menu"`，
/// 对局中途掉线 / 退出时的第一包）。和 ui/js/main.js 的 isMenu 同一判法。
fn is_menu(v: &serde_json::Value) -> bool {
    v.get("map").is_none()
        && v.get("player").and_then(|p| p.as_object()).is_some_and(|o| {
            o.is_empty() || o.get("activity").and_then(|a| a.as_str()) == Some("menu")
        })
}

fn is_post_game(v: &serde_json::Value) -> bool {
    v.get("map").and_then(|m| m.get("game_state")).and_then(|s| s.as_str())
        == Some("DOTA_GAMERULES_STATE_POST_GAME")
}

/// **只录标准地图**（2026-12-07 用户定，白名单而不是排除）：`map.name` 是 `start`、`map.customgamename` 为空。
/// 活动、游乐厅、英雄演示、教程都是自定义玩法，一律不录。和 ui/js/match.js 的 standardMap 同一判法，说明在那边。
/// 没有 `map` 的包返回 `None`（不知道，跟着当前文件走）
fn standard_map(v: &serde_json::Value) -> Option<(bool, String)> {
    let m = v.get("map")?;
    let name = m.get("name").and_then(|s| s.as_str()).unwrap_or("");
    let custom = m.get("customgamename").and_then(|s| s.as_str()).unwrap_or("");
    let what = format!("地图 {}，自定义游戏 {}", if name.is_empty() { "?" } else { name },
                       if custom.is_empty() { "无" } else { custom });
    Some((name == "start" && custom.is_empty(), what))
}

/// 这一包说自己属于哪一局。`"0"` 和空串当作"不知道"——主菜单就是这个样子。
fn match_id(v: &serde_json::Value) -> Option<String> {
    let s = v.get("map")?.get("matchid")?.as_str()?;
    if s.is_empty() || s == "0" { None } else { Some(s.to_string()) }
}

/// 收尾之后把 matchid 补进文件名：`raw_<秒>.jsonl.gz` -> `raw_<秒>_m<matchid>.jsonl.gz`。
///
/// **时间戳留在前面**：同一局可能被录两次（比如回放看两遍），只有 matchid 会撞名。
/// 改名放在 `finish()` 之后——这时文件已经关上了，是一次普通的重命名；
/// 不去动正在写的那个文件的名字，Windows 上那取决于句柄的共享位，不值得赌。
/// 若目标文件名已存在，顺延纯数字时间戳（保持 `raw_<数字>_m<id>.jsonl.gz` 兼容所有工具脚本及字典序）。
fn tag_with_match(path: std::path::PathBuf, id: Option<&str>) -> std::path::PathBuf {
    let Some(id) = id else { return path };
    // matchid 是 GSI 包里的字符串，拼进文件名之前只认纯数字：带 `..\` 之类的能把文件挪出录制目录
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
        return path;
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return path };
    let Some(stem) = name.strip_suffix(".jsonl.gz") else { return path };
    if stem.contains("_m") {
        return path;
    }
    let mut to = path.with_file_name(format!("{stem}_m{id}.jsonl.gz"));
    if to.exists() {
        let mut found = None;
        if let Some(mut ts) = stem.strip_prefix("raw_").and_then(|s| s.parse::<u64>().ok()) {
            for _ in 0..1000 {
                ts = ts.saturating_add(1);
                let cand = path.with_file_name(format!("raw_{ts}_m{id}.jsonl.gz"));
                if !cand.exists() {
                    found = Some(cand);
                    break;
                }
            }
        }
        let Some(cand) = found else {
            logf!(Level::Warn, "[record] 改名目标均已存在，保留原名（{}）", path.display());
            return path;
        };
        to = cand;
    }
    match std::fs::rename(&path, &to) {
        Ok(()) => to,
        Err(e) => {
            logf!(Level::Warn, "[record] 改名失败（{} -> {}）: {e}",
                  path.display(), to.display());
            path
        }
    }
}

/// 原子创建不冲突的录制文件（`create_new`），冲突时顺延纯数字时间戳。
fn create_unique_file(dir: &std::path::Path, start_ts: u64) -> std::io::Result<(std::path::PathBuf, std::fs::File, u64)> {
    let mut ts = start_ts;
    for _ in 0..1000 {
        let path = dir.join(format!("raw_{ts}.jsonl.gz"));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(f) => return Ok((path, f, ts)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => ts = ts.saturating_add(1),
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "录制文件名冲突次数过多"))
}

fn size(p: &std::path::Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

impl Recorder {
    /// 收尾。**这是唯一会调 `finish()` 的地方**，四条路都汇到这里：
    /// 开关关掉、程序退出、断流看门狗、写入出错。
    fn close(&mut self, why: &str) {
        let Some(enc) = self.sink.take() else { return };
        let path = CURRENT.lock().unwrap().take();
        let id = self.match_id.take();
        match enc.finish() {
            Ok(_) => {
                let p = path.map(|p| tag_with_match(p, id.as_deref()));
                logf!(Level::Info, "[record] 收尾（{why}）：{}",
                      p.map(|p| p.display().to_string()).unwrap_or_default());
            }
            Err(e) => logf!(Level::Error, "[record] 收尾失败（{why}）: {e}"),
        }
        self.since_flush = 0;
        self.ended_at = None;
    }

    /// 比赛结束够久了没有：到了就收尾，并记住这一局，别让它后面的结算包再建新文件。
    fn seal_if_ended(&mut self) {
        let Some(t) = self.ended_at else { return };
        if now().saturating_sub(t) < POST_TAIL_SECS {
            return;
        }
        self.sealed = self.match_id.clone();
        self.close("比赛结束");
    }

    /// 懒建文件：只有真有数据要写的时候才建。
    ///
    /// **这样"勾上开关但没开游戏"不再产生任何文件**，也就不会再留下 0 字节的空壳；
    /// 文件名里的时间戳含义也从"你什么时候拨的开关"变成了"数据什么时候开始"。
    fn open(&mut self, app: &tauri::AppHandle) -> bool {
        let Some(d) = dir(app) else {
            logf!(Level::Error, "[record] 找不到录制目录，停止录制");
            self.enabled = false;
            self.halted = true;
            return false;
        };
        if let Err(e) = std::fs::create_dir_all(&d) {
            logf!(Level::Error, "[record] 建录制目录失败，停止录制: {e}");
            self.enabled = false;
            self.halted = true;
            return false;
        }
        let start_ts = now().max(self.last_ts.saturating_add(1));
        match create_unique_file(&d, start_ts) {
            Ok((path, f, ts)) => {
                self.last_ts = ts;
                logf!(Level::Info, "[record] 开始录制 {}", path.display());
                *CURRENT.lock().unwrap() = Some(path);
                self.sink = Some(GzEncoder::new(f, Compression::default()));
                self.since_flush = 0;
                true
            }
            Err(e) => {
                logf!(Level::Error, "[record] 建文件失败，停止录制: {e}");
                self.enabled = false;
                self.halted = true;
                false
            }
        }
    }
}

/// 启动录制子系统。必须在 GSI 起来之前调用。
pub fn init(app: &tauri::AppHandle) {
    *REC.lock().unwrap() = Some(Recorder {
        enabled: false, halted: false, last_ts: 0, sink: None, since_flush: 0,
        match_id: None, ended_at: None, sealed: None, skipped: None,
    });
    refresh(app);
    watchdog();
}

/// 按当前设置开关录制。**由 `set_settings` 直接调用**，所以拨动开关立刻生效，
/// 不再等 GSI 推包——那正是原先失灵的根源。
pub fn refresh(app: &tauri::AppHandle) {
    // **录制是开发者工具**：`devTools` 为真才认 `recordMatches`。万一开关早先被打开过，
    // 没有 `devTools` 也不录——一局 4~90 MB，普通用户用不上。
    let s = crate::settings::load(app);
    let want = s["devTools"].as_bool().unwrap_or(false)
        && s["recordMatches"].as_bool().unwrap_or(false);
    let mut g = REC.lock().unwrap();
    let Some(r) = g.as_mut() else { return };
    if !want {
        r.halted = false;
    }
    if want && r.halted {
        return;
    }
    if want == r.enabled {
        return;
    }
    r.enabled = want;
    if want {
        logf!(Level::Info, "[record] 录制已开启，等第一包数据再建文件");
    } else {
        r.close("关闭开关");
        logf!(Level::Info, "[record] 录制已停止");
    }
}

/// 写一包。文件在这里懒建，所以调用方不需要关心有没有开着。
///
/// 收的是解析好的 `Value` 而不是字符串：换局要看 `map.matchid`，
/// 而 gsi.rs 那边本来就已经解析过一次了，没必要为了取一个字段再解析一遍。
pub fn write(app: &tauri::AppHandle, v: &serde_json::Value) {
    let mut g = REC.lock().unwrap();
    let Some(r) = g.as_mut() else { return };
    if !r.enabled {
        return;
    }
    // **回到主菜单就收尾**，这一包不写。主菜单的包是 `{"provider", "player":{}, "events":[]}`：
    // 没有 `map`、`player` 是空对象；对局中途从不出现（十三份录制核对过）。
    // 掉线 / 退出时的第一包 `player` 还带着 steamid、名字和 `activity: "menu"`，也算（见 is_menu）。
    // 不这样做的话，主菜单 30 秒一个的心跳会让断流看门狗（`IDLE_SECS` = 40）永远等不到，
    // 自己打完一局文件就一直开着。见 design/overlay.md「回到主菜单就收尾」。
    if r.sink.is_some() && is_menu(v) {
        r.close("回到主菜单");
        return;
    }
    // 换局就收尾，下面会懒建新文件。**两个都是真 matchid 且不相等**才算换局：
    // `map` 段可能整包缺席（GSI 推的是增量），matchid 也可能是 "0" 或没有，
    // 这些一律当"不知道"，跟着当前文件走，不要凭空造出一堆碎文件。
    // （主菜单的包已经在上面收尾了，走不到这里。）
    let id = match_id(v);
    if let (Some(now), Some(cur)) = (id.as_deref(), r.match_id.as_deref()) {
        if now != cur {
            r.close("换局");
        }
    }
    // **不是标准地图不录**（见 standard_map）。换局时上面已经收过尾了，这里的 close 只防同一局中途地图名变了
    if let Some((false, what)) = standard_map(v) {
        r.close("不是标准地图");
        let key = format!("{id:?} {what}");
        if r.skipped.as_deref() != Some(key.as_str()) {
            logf!(Level::Info, "[record] 不录这一局（{}）：{what}", id.as_deref().unwrap_or("没有 matchid"));
            r.skipped = Some(key);
        }
        return;
    }
    let post = is_post_game(v);
    // 已经因比赛结束收尾的那一局，结算期间的包不再录。**只挡 POST_GAME 的包**：
    // 同一局的回放从头再看一遍时状态会退回去，那是新的一次录制，照常建文件
    if r.sink.is_none() && post && id.is_some() && id == r.sealed {
        return;
    }
    if r.sink.is_none() {
        // **没有 matchid 的包不建文件。** Dota 在主菜单里推的是这样的心跳包：
        // `{"provider":{…},"player":{},"events":[]}`，一包 114 字节。
        // 懒建是"第一包数据到来时才建"，而心跳包也算数据——于是断流封口之后
        // 只要 Dota 还开着，就会立刻建出一个只有心跳包的空壳文件。
        // 开关叫「记录对局数据」，没有对局就不该有文件。
        if id.is_none() {
            return;
        }
        if !r.open(app) {
            return;
        }
    }
    if id.is_some() {
        r.match_id = id;
    }
    if post && r.ended_at.is_none() {
        r.ended_at = Some(now());
    }
    let line = v.to_string();
    let Some(enc) = r.sink.as_mut() else { return };
    if writeln!(enc, "{line}").is_err() {
        logf!(Level::Error, "[record] 写入失败，停止录制");
        r.enabled = false;
        r.halted = true;
        r.close("写入失败");
        return;
    }
    LAST_WRITE.store(now(), Ordering::Relaxed);
    r.since_flush += 1;
    if r.since_flush >= FLUSH_EVERY {
        r.since_flush = 0;
        if enc.flush().is_err() {
            logf!(Level::Error, "[record] flush 失败，停止录制");
            r.enabled = false;
            r.halted = true;
            r.close("flush 失败");
            return;
        }
    }
    r.seal_if_ended();
}

/// 程序退出时收尾。挂在 `RunEvent::Exit` 上——托盘退出走 `app.exit()`，
/// 析构不会执行，不在这里 finish 就会丢掉最后没 flush 的那一段。
pub fn shutdown() {
    if let Some(r) = REC.lock().unwrap().as_mut() {
        r.close("程序退出");
    }
}

/// 看门狗：2 秒一跳，管三件事。
///
/// 1. **断流** —— 超过 `IDLE_SECS` 没写过东西就给当前文件收尾封口。
///    之后若又来了包，`write` 会懒建一个新文件。
/// 2. **文件被删** —— 见 `vanished()`。
/// 3. **比赛结束** —— 结束后 GSI 可能只剩 30 秒一个的心跳，等下一包才收尾就太晚了，
///    这里按时间补一刀（`POST_TAIL_SECS`）。
fn watchdog() {
    std::thread::spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_secs(2));
        let mut g = REC.lock().unwrap();
        let Some(r) = g.as_mut() else { continue };
        if r.sink.is_none() {
            continue;
        }
        // 必须在持有 REC 锁并确认 sink 存在后再读 LAST_WRITE：
        // 避免锁外算出旧的 idle=true，而此时 write() 刚为新一局建文件写入首包，导致新文件被误封口
        let last = LAST_WRITE.load(Ordering::Relaxed);
        let idle = last != 0 && now().saturating_sub(last) >= IDLE_SECS;
        if idle {
            r.close("断流");
        } else if r.ended_at.is_some() {
            r.seal_if_ended();
        } else if vanished() {
            // 收尾的是个幽灵句柄，写不到任何地方，但要把 sink 清掉，
            // 好让下一包懒建出一个新文件，这一局剩下的部分还能录到
            logf!(Level::Error,
                  "[record] 录制文件不见了（被外部删除？），这之前写的那段已经丢失；换新文件继续");
            r.close("文件被删");
        }
    });
}

/// 正在录的那个文件还在不在。
///
/// **Rust 的 `File::create` 在 Windows 上默认带 `FILE_SHARE_DELETE`**，所以
/// 外部（资源管理器、清理工具）可以删掉我们正在写的文件。删掉之后它进入"删除挂起"：
/// 目录项没了，而我们的句柄照样可写——实测 `write_all` 和 `flush` **都返回 `Ok`**。
/// 没有任何一层会报错，2026-09-19 就这么静默丢了 26 分钟的数据。
///
/// 不去改 `share_mode` 挡住删除：那只会让资源管理器弹"文件正在使用"，
/// 而用户并不知道哪个是正在录的。**让删除成功、但别让它静默。**
fn vanished() -> bool {
    match CURRENT.lock().unwrap().as_deref() {
        Some(p) => !p.exists(),
        None => false,
    }
}

/// 开发区那一行：有几个文件、一共多大。
#[tauri::command]
pub fn records_stat(app: tauri::AppHandle) -> serde_json::Value {
    let fs_ = files(&app);
    serde_json::json!({ "count": fs_.len(), "bytes": fs_.iter().map(|p| size(p)).sum::<u64>() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "helper2_record_test_{tag}_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn detects_menu_post_game_standard_map_and_match_id() {
        assert!(is_menu(&json!({"player": {}, "events": []})));
        assert!(is_menu(&json!({"player": {"activity": "menu"}})));
        assert!(!is_menu(&json!({"map": {"name": "start"}, "player": {}})));

        assert!(is_post_game(&json!({"map": {"game_state": "DOTA_GAMERULES_STATE_POST_GAME"}})));
        assert!(!is_post_game(&json!({"map": {"game_state": "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS"}})));

        assert_eq!(standard_map(&json!({"map": {"name": "start", "customgamename": ""}})).map(|x| x.0), Some(true));
        assert_eq!(standard_map(&json!({"map": {"name": "start", "customgamename": "overthrow"}})).map(|x| x.0), Some(false));
        assert_eq!(standard_map(&json!({"map": {"name": "hero_demo_main", "customgamename": ""}})).map(|x| x.0), Some(false));
        assert!(standard_map(&json!({"player": {}})).is_none());

        assert_eq!(match_id(&json!({"map": {"matchid": "9154780826"}})), Some("9154780826".into()));
        assert_eq!(match_id(&json!({"map": {"matchid": "0"}})), None);
        assert_eq!(match_id(&json!({"map": {"matchid": ""}})), None);
    }

    #[test]
    fn unique_file_and_tag_with_match_avoid_overwrite_and_traversal() {
        let dir = temp_dir("unique");
        let (p1, _f1, ts1) = create_unique_file(&dir, 1700000000).unwrap();
        let (p2, _f2, ts2) = create_unique_file(&dir, 1700000000).unwrap();
        assert_eq!(ts1, 1700000000);
        assert_eq!(ts2, 1700000001);
        assert_ne!(p1, p2);
        drop((_f1, _f2));

        // 路径穿越 matchid 必须被拒，原文件不变
        let stayed = tag_with_match(p1.clone(), Some("..\\evil"));
        assert_eq!(stayed, p1);

        // 正常改名
        let tagged1 = tag_with_match(p1, Some("12345"));
        assert_eq!(tagged1.file_name().unwrap(), "raw_1700000000_m12345.jsonl.gz");
        assert!(tagged1.is_file());

        // 若目标已存在，顺延纯数字时间戳而不覆盖
        let clash_src = dir.join("raw_1700000000.jsonl.gz");
        std::fs::write(&clash_src, b"second").unwrap();
        let tagged2 = tag_with_match(clash_src, Some("12345"));
        assert_eq!(tagged2.file_name().unwrap(), "raw_1700000001_m12345.jsonl.gz");
        assert!(tagged1.is_file() && tagged2.is_file());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
