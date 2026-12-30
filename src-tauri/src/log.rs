use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Manager;

#[derive(Debug, PartialEq, PartialOrd, Clone, Copy)]
pub enum Level {
    Error = 0,
    Warn = 1,
    Info = 2,
    Debug = 3,
}

impl Level {
    fn parse(s: &str) -> Level {
        match s {
            "error" => Level::Error,
            "warn" => Level::Warn,
            "info" => Level::Info,
            _ => Level::Debug,
        }
    }
    fn tag(self) -> &'static str {
        match self {
            Level::Error => "ERROR",
            Level::Warn => "WARN",
            Level::Info => "INFO",
            Level::Debug => "DEBUG",
        }
    }
}

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
/// 运行期轮转 rename 失败时的退避量，避免每条日志都反复尝试 rename
const ROTATE_BACKOFF: u64 = 64 * 1024;
const UTF8_BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];

struct LogState {
    path: PathBuf,
    backup: PathBuf,
    level: Level,
    written: u64,
}

static STATE: Mutex<Option<LogState>> = Mutex::new(None);

pub fn init(app: &tauri::AppHandle) {
    let Ok(dir) = app.path().app_config_dir().map(|d| d.join("logs")) else { return };
    let _ = std::fs::create_dir_all(&dir);
    let file = dir.join("helper2.log");
    let backup = dir.join("helper2.1.log");
    // 超过 5MB 轮转一次，只留一个备份，够排查用
    if std::fs::metadata(&file).map(|m| m.len() > MAX_LOG_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(&file, &backup);
    }
    // 新建时写 UTF-8 BOM：日志是给人看的，中文 Windows 上有些工具不带 BOM 会认错编码
    if !file.exists() {
        if let Ok(mut f) = std::fs::File::create(&file) {
            let _ = f.write_all(&UTF8_BOM);
        }
    }
    let written = std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
    // **先能写、再读设置**：读设置本身可能要记一条 Warn（settings.json 坏了，见 settings::load），
    // 先按 Warn 打开，读到用户设的级别再换上
    *STATE.lock().unwrap() = Some(LogState { path: file, backup, level: Level::Warn, written });
    let level = Level::parse(crate::settings::load(app)["logLevel"].as_str().unwrap_or("info"));
    if let Some(s) = STATE.lock().unwrap().as_mut() {
        s.level = level;
    }
}

/// 运行期热切换日志级别（由 `settings::set_settings` 调用）。
/// 持锁期间绝不调 `logf!`（Mutex 不可重入）。
pub fn set_level(s: &str) {
    if let Some(state) = STATE.lock().unwrap().as_mut() {
        state.level = Level::parse(s);
    }
}

/// 时间戳：本地时间，`2026-09-19 22:33:26`。
///
/// 原先写的是 Unix 秒。机器友好，人不友好——查"那局录制怎么没了"的时候每一行都要
/// 手动换算，而这类排查恰恰全靠在时间线上把事件对起来。
///
/// 用 `GetLocalTime` 而不是自己从 `SystemTime` 换算：它直接给本地时间，
/// 时区和夏令时都归系统管，我们一行算式都不用写。
fn stamp() -> String {
    // SAFETY: 只读当前时间，无参数、无指针，不会失败
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
}

/// 保持按需打开（不长持 File 句柄，避免 Windows 上用户删掉旧日志后句柄静默写进幽灵文件），
/// 同时支持运行期超限轮转与空文件自动补 UTF-8 BOM。
fn write_to_state(s: &mut LogState, line: &str, max_bytes: u64) {
    let bytes = line.len() as u64;
    if s.written.saturating_add(bytes) > max_bytes {
        match std::fs::rename(&s.path, &s.backup) {
            Ok(()) => s.written = 0,
            Err(_) => s.written = max_bytes.saturating_sub(ROTATE_BACKOFF),
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&s.path) {
        if f.metadata().map(|m| m.len() == 0).unwrap_or(false) {
            let _ = f.write_all(&UTF8_BOM);
            s.written = UTF8_BOM.len() as u64;
        }
        if f.write_all(line.as_bytes()).is_ok() {
            s.written = s.written.saturating_add(bytes);
        }
    }
}

pub fn write(level: Level, msg: &str) {
    let mut guard = STATE.lock().unwrap();
    let Some(s) = guard.as_mut() else { return };
    if level > s.level {
        return;
    }
    let line = format!("{} [{}] {msg}\n", stamp(), level.tag());
    write_to_state(s, &line, MAX_LOG_BYTES);
}

#[macro_export]
macro_rules! logf {
    ($lv:expr, $($a:tt)*) => { $crate::log::write($lv, &format!($($a)*)) };
}

/// 前端错误转发。没有它的话，正式版里前端一抛异常就是面板空白且无声无息。
#[tauri::command]
pub fn log_front(level: String, msg: String) {
    write(Level::parse(&level), &format!("[front] {msg}"));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "helper2_log_test_{tag}_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn level_parse_and_ordering() {
        assert_eq!(Level::parse("error"), Level::Error);
        assert_eq!(Level::parse("warn"), Level::Warn);
        assert_eq!(Level::parse("info"), Level::Info);
        assert_eq!(Level::parse("debug"), Level::Debug);
        assert!(Level::Error < Level::Warn && Level::Warn < Level::Info && Level::Info < Level::Debug);
    }

    #[test]
    fn writes_bom_rotates_at_runtime_and_recovers_after_delete() {
        let dir = temp_dir("rotate");
        let path = dir.join("helper2.log");
        let backup = dir.join("helper2.1.log");
        let mut s = LogState { path: path.clone(), backup: backup.clone(), level: Level::Info, written: 0 };

        write_to_state(&mut s, "first line\n", 40);
        let raw = std::fs::read(&path).unwrap();
        assert!(raw.starts_with(&UTF8_BOM));
        assert!(String::from_utf8_lossy(&raw[3..]).contains("first line"));

        // 写到超过 40 字节，触发运行期轮转
        write_to_state(&mut s, "second very long line that triggers rotation\n", 40);
        assert!(backup.is_file());
        let cur = std::fs::read(&path).unwrap();
        assert!(cur.starts_with(&UTF8_BOM));
        assert!(String::from_utf8_lossy(&cur[3..]).contains("second very long line"));

        // 模拟用户删掉当前日志后继续写入：应自动带 BOM 重建
        std::fs::remove_file(&path).unwrap();
        write_to_state(&mut s, "after delete\n", 400);
        let recreated = std::fs::read(&path).unwrap();
        assert!(recreated.starts_with(&UTF8_BOM));
        assert!(String::from_utf8_lossy(&recreated[3..]).contains("after delete"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
