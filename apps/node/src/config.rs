use clap::{ArgAction, Parser};
use std::path::PathBuf;

const DEFAULT_BIND: &str = "127.0.0.1:8787";
const DEFAULT_NODE_NAME: &str = "KuriTV Node";
const DEFAULT_RATE_LIMIT_PER_MIN: u32 = 240;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeConfig {
    pub bind: String,
    pub node_name: String,
    pub password: Option<String>,
    pub secret: Option<String>,
    pub cors_origins: Vec<String>,
    pub static_dir: Option<PathBuf>,
    pub enable_proxy: bool,
    pub enable_cache: bool,
    pub trust_proxy: bool,
    pub rate_limit_per_min: u32,
}

impl Default for NodeConfig {
    fn default() -> Self {
        Self {
            bind: DEFAULT_BIND.into(),
            node_name: DEFAULT_NODE_NAME.into(),
            password: None,
            secret: None,
            cors_origins: Vec::new(),
            static_dir: None,
            enable_proxy: true,
            enable_cache: true,
            trust_proxy: false,
            rate_limit_per_min: DEFAULT_RATE_LIMIT_PER_MIN,
        }
    }
}

#[derive(Debug, Parser)]
#[command(name = "kuritv-node", version, about = "KuriTV standalone node server")]
struct CliArgs {
    #[arg(long, env = "KURITV_BIND")]
    bind: Option<String>,

    #[arg(long, env = "PORT")]
    port: Option<String>,

    #[arg(long, env = "KURITV_NODE_NAME")]
    node_name: Option<String>,

    #[arg(long, env = "KURITV_PASSWORD", hide_env_values = true)]
    password: Option<String>,

    #[arg(long, env = "KURITV_SECRET", hide_env_values = true)]
    secret: Option<String>,

    #[arg(long, env = "KURITV_CORS_ORIGINS", value_delimiter = ',')]
    cors_origins: Vec<String>,

    #[arg(long, env = "KURITV_STATIC_DIR")]
    static_dir: Option<String>,

    #[arg(
        long,
        env = "KURITV_ENABLE_PROXY",
        default_value_t = true,
        action = ArgAction::Set,
        value_parser = parse_bool
    )]
    enable_proxy: bool,

    #[arg(
        long = "cache",
        env = "KURITV_CACHE",
        default_value_t = true,
        action = ArgAction::Set,
        value_parser = parse_bool
    )]
    enable_cache: bool,

    #[arg(
        long,
        env = "KURITV_TRUST_PROXY",
        default_value_t = false,
        action = ArgAction::Set,
        value_parser = parse_bool
    )]
    trust_proxy: bool,

    #[arg(
        long,
        env = "KURITV_RATE_LIMIT_PER_MIN",
        default_value_t = DEFAULT_RATE_LIMIT_PER_MIN
    )]
    rate_limit_per_min: u32,
}

fn parse_bool(raw: &str) -> Result<bool, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" => Ok(true),
        "0" | "false" | "no" => Ok(false),
        _ => Err(format!(
            "invalid boolean value '{raw}'; expected 0, false, no, 1, true, or yes"
        )),
    }
}

impl From<CliArgs> for NodeConfig {
    fn from(args: CliArgs) -> Self {
        let bind = args
            .bind
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                args.port
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|p| format!("0.0.0.0:{p}"))
            })
            .unwrap_or_else(|| DEFAULT_BIND.into());

        let node_name = args
            .node_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| DEFAULT_NODE_NAME.into());

        let password = args.password.filter(|s| !s.is_empty());
        let secret = args.secret.filter(|s| !s.is_empty());

        let cors_origins = args
            .cors_origins
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let static_dir = args
            .static_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        Self {
            bind,
            node_name,
            password,
            secret,
            cors_origins,
            static_dir,
            enable_proxy: args.enable_proxy,
            enable_cache: args.enable_cache,
            trust_proxy: args.trust_proxy,
            rate_limit_per_min: args.rate_limit_per_min,
        }
    }
}

impl NodeConfig {
    pub fn parse() -> Self {
        CliArgs::parse().into()
    }

    #[cfg(test)]
    pub fn try_parse_from<I, T>(iter: I) -> Result<Self, clap::Error>
    where
        I: IntoIterator<Item = T>,
        T: Into<std::ffi::OsString> + Clone,
    {
        CliArgs::try_parse_from(iter).map(Self::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, ffi::OsString, sync::Mutex};

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    const ALL_ENV_KEYS: &[&str] = &[
        "KURITV_BIND",
        "PORT",
        "KURITV_NODE_NAME",
        "KURITV_PASSWORD",
        "KURITV_SECRET",
        "KURITV_CORS_ORIGINS",
        "KURITV_STATIC_DIR",
        "KURITV_ENABLE_PROXY",
        "KURITV_CACHE",
        "KURITV_TRUST_PROXY",
        "KURITV_RATE_LIMIT_PER_MIN",
    ];

    struct EnvGuard {
        saved: Vec<(&'static str, Option<OsString>)>,
    }

    impl EnvGuard {
        fn clear() -> Self {
            let saved = ALL_ENV_KEYS
                .iter()
                .map(|&k| {
                    let prev = env::var_os(k);
                    env::remove_var(k);
                    (k, prev)
                })
                .collect();
            Self { saved }
        }

        fn set(&self, key: &str, value: &str) {
            env::set_var(key, value);
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            for (k, prev) in &self.saved {
                match prev {
                    Some(v) => env::set_var(k, v),
                    None => env::remove_var(k),
                }
            }
        }
    }

    #[test]
    fn parses_legacy_env_values_and_port_fallback() {
        let _lock = ENV_LOCK.lock().unwrap();
        let guard = EnvGuard::clear();
        guard.set("KURITV_ENABLE_PROXY", "no");
        guard.set("KURITV_CACHE", "0");
        guard.set("PORT", "9090");
        guard.set("KURITV_NODE_NAME", "  My Node  ");
        guard.set("KURITV_PASSWORD", "pass123");
        guard.set("KURITV_SECRET", "sec456");
        guard.set(
            "KURITV_CORS_ORIGINS",
            "https://a.example, , https://b.example ",
        );
        guard.set("KURITV_STATIC_DIR", " /srv/web ");
        guard.set("KURITV_TRUST_PROXY", "yes");
        guard.set("KURITV_RATE_LIMIT_PER_MIN", "0");

        let cfg = NodeConfig::try_parse_from(["kuritv-node"]).unwrap();
        assert_eq!(cfg.bind, "0.0.0.0:9090");
        assert_eq!(cfg.node_name, "My Node");
        assert_eq!(cfg.password.as_deref(), Some("pass123"));
        assert_eq!(cfg.secret.as_deref(), Some("sec456"));
        assert_eq!(
            cfg.cors_origins,
            vec!["https://a.example", "https://b.example"]
        );
        assert_eq!(cfg.static_dir, Some(PathBuf::from("/srv/web")));
        assert!(!cfg.enable_proxy);
        assert!(!cfg.enable_cache);
        assert!(cfg.trust_proxy);
        assert_eq!(cfg.rate_limit_per_min, 0);
    }

    #[test]
    fn kuritv_bind_takes_precedence_over_port_and_defaults_match() {
        let _lock = ENV_LOCK.lock().unwrap();
        let guard = EnvGuard::clear();

        let defaults = NodeConfig::try_parse_from(["kuritv-node"]).unwrap();
        assert_eq!(defaults, NodeConfig::default());

        guard.set("KURITV_BIND", "127.0.0.1:7777");
        guard.set("PORT", "9090");
        guard.set("KURITV_ENABLE_PROXY", "YES");
        guard.set("KURITV_CACHE", "1");
        guard.set("KURITV_TRUST_PROXY", "false");

        let cfg = NodeConfig::try_parse_from(["kuritv-node"]).unwrap();
        assert_eq!(cfg.bind, "127.0.0.1:7777");
        assert!(cfg.enable_proxy);
        assert!(cfg.enable_cache);
        assert!(!cfg.trust_proxy);
        assert_eq!(cfg.rate_limit_per_min, 240);
    }

    #[test]
    fn rejects_invalid_boolean_values() {
        let _lock = ENV_LOCK.lock().unwrap();
        let guard = EnvGuard::clear();
        guard.set("KURITV_ENABLE_PROXY", "maybe");

        assert!(NodeConfig::try_parse_from(["kuritv-node"]).is_err());
    }
}
