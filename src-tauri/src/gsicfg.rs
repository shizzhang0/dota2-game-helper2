use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;
use crate::log::Level;
use crate::logf;

const CFG_NAME: &str = "gamestate_integration_helper2.cfg";
/// Dota 每包都会把这里的 auth 段原样带回来（body 里的 `auth.token`），gsi.rs 拿它认包。
/// **改这个值记得 CFG 里一起改**——CFG 内容一变，ensure_cfg 下次启动就重写配置文件，这是预期的。
pub(crate) const AUTH_TOKEN: &str = "dota2-game-helper2";
const CFG: &str = r#""dota2-game-helper2"
{
  "uri" "http://127.0.0.1:53000/"
  "timeout" "5.0"
  "buffer" "0.1"
  "throttle" "0.1"
  "heartbeat" "30.0"
  "auth"
  {
    "token" "dota2-game-helper2"
  }
  "data"
  {
    "provider" "1"
    "map" "1"
    "player" "1"
    "hero" "1"
    "abilities" "1"
    "items" "1"
    "events" "1"
    "minimap" "1"
  }
}
"#;

pub(crate) fn steam_path() -> Option<PathBuf> {
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Valve\Steam")
        .ok()?;
    let p: String = key.get_value("SteamPath").ok()?;
    Some(PathBuf::from(p.replace('/', "\\")))
}

/// 规范化 Windows 路径用于去重：统一反斜杠、保留盘符根目录 `D:\` 尾斜杠、转 ASCII 小写。
fn normalize_lib_key(p: &Path) -> String {
    let mut s = p.to_string_lossy().replace('/', "\\");
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    s.to_ascii_lowercase()
}

fn parse_library_paths(steam: &Path, vdf_text: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |p: PathBuf| {
        let key = normalize_lib_key(&p);
        if seen.insert(key) {
            out.push(p);
        }
    };
    push(steam.to_path_buf());
    for line in vdf_text.lines() {
        let t = line.trim();
        if t.starts_with("\"path\"") {
            if let Some(v) = t.split('"').nth(3).filter(|s| !s.is_empty()) {
                push(PathBuf::from(v.replace("\\\\", "\\").replace('/', "\\")));
            }
        }
    }
    out
}

/// Steam 可能装多个库，Dota 不一定在主库里，逐个找（去重）。
fn libraries(steam: &Path) -> Vec<PathBuf> {
    let vdf = steam.join("steamapps").join("libraryfolders.vdf");
    let text = fs::read_to_string(&vdf).unwrap_or_default();
    parse_library_paths(steam, &text)
}

/// 每个 Steam 库里 Dota 的 `game/dota` 目录，不管存不存在
pub(crate) fn dota_dirs() -> Vec<PathBuf> {
    let Some(steam) = steam_path() else { return vec![] };
    libraries(&steam)
        .into_iter()
        .map(|lib| lib.join("steamapps").join("common").join("dota 2 beta").join("game").join("dota"))
        .collect()
}

/// 每个 Steam 库里 Dota 的 GSI 配置目录（`.../dota/cfg/gamestate_integration`），不管存不存在
fn gsi_dirs() -> Vec<PathBuf> {
    dota_dirs().into_iter().map(|d| d.join("cfg").join("gamestate_integration")).collect()
}

/// 卸载时删掉我们写的那个配置（nsis 卸载前带 `--cleanup` 启动程序，见 windows/hooks.nsh）。
/// 只删自己那一个文件，目录里别的程序的配置不碰
pub fn remove_cfg() {
    for dir in gsi_dirs() {
        let file = dir.join(CFG_NAME);
        if file.is_file() {
            let _ = fs::remove_file(&file);
        }
    }
}

/// 首次运行把 GSI 配置写进 Dota 的 cfg 目录。找不到就只提示，不当作错误
/// （用户可以手动放，程序其余部分照常工作）。
pub fn ensure_cfg() {
    if steam_path().is_none() {
        logf!(Level::Error, "[gsicfg] 注册表里没找到 Steam，请手动放置 {CFG_NAME}");
        return;
    }
    let mut found = false;
    for dota_dir in dota_dirs() {
        // 校验 pak01_dir.vpk 存在，避免写入迁盘后遗留的空 cfg 目录（同 tools/sync_constants.py）
        let cfg_dir = dota_dir.join("cfg");
        if !dota_dir.join("pak01_dir.vpk").is_file() || !cfg_dir.is_dir() {
            continue;
        }
        found = true;
        let dir = cfg_dir.join("gamestate_integration");
        if let Err(e) = fs::create_dir_all(&dir) {
            logf!(Level::Error, "[gsicfg] 建目录失败（{}）: {e}", dir.display());
            continue;
        }
        let file = dir.join(CFG_NAME);
        if fs::read_to_string(&file).map(|s| s == CFG).unwrap_or(false) {
            logf!(Level::Info, "[gsicfg] 配置已是最新: {}", file.display());
            continue;
        }
        match fs::write(&file, CFG) {
            Ok(()) => logf!(Level::Info, "[gsicfg] 已写入 {}", file.display()),
            Err(e) => logf!(Level::Error, "[gsicfg] 写入失败（{}）: {e}", file.display()),
        }
    }
    if !found {
        logf!(Level::Error, "[gsicfg] 未找到 Dota 2 安装目录，请手动放置 {CFG_NAME}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cfg_contains_auth_token() {
        assert!(CFG.contains(&format!("\"token\" \"{AUTH_TOKEN}\"")));
    }

    #[test]
    fn deduplicates_libraries_and_preserves_drive_root() {
        let vdf = r#"
"libraryfolders"
{
	"0"
	{
		"path"		"C:\\Program Files (x86)\\Steam\\"
	}
	"1"
	{
		"path"		"D:\\"
	}
	"2"
	{
		"path"		"d:/"
	}
	"3"
	{
		"path"		"E:\\SteamLibrary"
	}
}
"#;
        let libs = parse_library_paths(Path::new(r"C:\Program Files (x86)\Steam"), vdf);
        assert_eq!(libs.len(), 3);
        assert_eq!(libs[0], PathBuf::from(r"C:\Program Files (x86)\Steam"));
        assert_eq!(libs[1], PathBuf::from(r"D:\"));
        assert_eq!(libs[2], PathBuf::from(r"E:\SteamLibrary"));
    }
}
