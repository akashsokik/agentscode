//! ACH-345: bounded, one-shot model discovery. No prompt, credentials, or payloads are logged.
use podcode_core::core_routes::{boot, models::*};
use serde_json::{json, Value};
use std::{collections::HashMap, path::{Path, PathBuf}, process::Stdio, sync::atomic::{AtomicU64, Ordering}, time::Duration};
use tokio::{io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader}, process::Command};

/// Identity of the selected OrcaCode binary, matching the original help cache.
#[derive(PartialEq)]
pub(super) struct BinaryStamp(PathBuf, u64, std::time::SystemTime);

impl BinaryStamp {
    pub(super) fn read(path: &Path) -> Option<Self> {
        let meta = path.metadata().ok()?;
        if !meta.is_file() || !is_executable(&meta) { return None; }
        Some(Self(path.to_owned(), meta.len(), meta.modified().ok()?))
    }
}

pub struct ModelIo {
    pub home: PathBuf,
    pub env: HashMap<String, String>,
    pub host: Option<PathBuf>,
    /// Finds no engine and runs nothing: unit tests never probe this machine's CLIs.
    pub inert: bool,
}
impl ModelIo {
    pub fn ambient() -> Self {
        let env: Value = json!(std::env::vars().collect::<HashMap<_, _>>());
        let env: HashMap<String, String> = serde_json::from_value(boot::without_script_overrides(&env)).unwrap();
        let home = env.get("HOME").or_else(|| env.get("USERPROFILE")).map(PathBuf::from).unwrap_or_default();
        let host_name = if cfg!(windows) { "podcode-engines.exe" } else { "podcode-engines" };
        let beside = std::env::current_exe().ok().and_then(|p| p.parent().map(|p|p.join(host_name)));
        let release = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/release").join(host_name);
        let host = beside.into_iter().chain([release]).find(|p| p.is_file());
        Self { home, env, host, inert: false }
    }
    /// No engine installed, nothing run (unit tests).
    pub fn inert() -> Self {
        Self { home: std::env::temp_dir(), env: HashMap::new(), host: None, inert: true }
    }
    fn command(&self, bin: &Path) -> Command {
        let mut command = Command::new(bin);
        command.env_clear().envs(&self.env).current_dir(&self.home)
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        command
    }
    pub fn find_binary(&self, name: &str) -> Option<PathBuf> {
        let mut dirs: Vec<_> = std::env::split_paths(self.env.get("PATH").map(String::as_str).unwrap_or("")).collect();
        dirs.extend([self.home.join(".local/bin"), self.home.join(".bun/bin"), self.home.join(".npm-global/bin"), PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]);
        dirs.into_iter().filter(|p| !p.as_os_str().is_empty()).map(|p| p.join(name)).find(|p| p.metadata().is_ok_and(|meta| meta.is_file() && is_executable(&meta)))
    }
    pub(super) async fn probe_engine(&self, engine: &str, bin: &Path) -> Value {
        let probe = |args: &[&str]| Probe { bin:bin.to_string_lossy().into(), args:args.iter().map(|s|s.to_string()).collect(), timeout_ms:15_000, max_stdout_bytes:1024*1024, stdin_null:true };
        let version = self.run(probe(&["--version"])).await.stdout;
        let version = version.as_deref().and_then(|s| {
            let line = s.trim().lines().next().unwrap_or("");
            regex::Regex::new(r"\d+\.\d+\.\d+").unwrap().find(line).map(|m|m.as_str().to_string()).or_else(||(!line.is_empty()).then(||line.into()))
        });
        let mut info = json!({"available":true,"path":bin,"version":version});
        if engine == "orcacode" {
            let help = self.run(probe(&["--help"])).await;
            let text = format!("{}\n{}",help.stdout.unwrap_or_default(),help.stderr);
            info["addDir"] = json!(regex::Regex::new(r"(?m)^\s*--add-dir\b").unwrap().is_match(&text));
        }
        info
    }

    pub(super) async fn engines(&self) -> (Value, Option<BinaryStamp>) {
        let jobs = [("claude","claude"),("codex","codex"),("orcacode","orcacode"),("antigravity","agy")].into_iter().map(|(engine,name)| async move {
            let Some(bin) = (!self.inert).then(|| self.find_binary(name)).flatten() else {
                return (engine, json!({"available":false,"path":null,"version":null}), None);
            };
            let stamp = if engine == "orcacode" { BinaryStamp::read(&bin) } else { None };
            (engine, self.probe_engine(engine, &bin).await, stamp)
        });
        let mut engines = json!({});
        let mut orca = None;
        for (name, info, stamp) in futures_util::future::join_all(jobs).await {
            engines[name] = info;
            if name == "orcacode" { orca = stamp; }
        }
        (engines, orca)
    }
    /// One deadline covers host spawn, the request write, and its matching reply. Child handles
    /// are killed/reaped on timeout; an answer first closes stdin so the host retires its CLI.
    pub async fn query(&self, query: Value, timeout: Duration) -> Result<Value, String> {
        static IDS: AtomicU64 = AtomicU64::new(1);
        let host = self.host.as_ref().ok_or("The Rust engine host is not installed.")?;
        let mut command = self.command(host);
        command.stdin(Stdio::piped()).stderr(Stdio::null());
        let mut child = command.spawn().map_err(|_| "The Rust engine host could not start.")?;
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let id = format!("models-{}",IDS.fetch_add(1,Ordering::Relaxed));
        let work = async {
            let text = format!("{}\n{}\n",json!({"t":"hello","protocol":1}),json!({"t":"query","id":id,"query":query}));
            stdin.write_all(text.as_bytes()).await.map_err(|_|"The Rust engine host stopped.")?;
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = Vec::new();
                let count = (&mut reader).take(1024*1024+1).read_until(b'\n',&mut line).await.map_err(|_|"The Rust engine host stopped.")?;
                if count == 0 { return Err("The Rust engine host stopped before answering."); }
                if line.len() > 1024*1024 { return Err("The Rust engine host reply was too large."); }
                let Ok(answer) = serde_json::from_slice::<Value>(&line) else { continue; };
                if answer["t"] == "query.result" && answer["id"] == id { return Ok(answer); }
            }
        };
        let result = tokio::time::timeout(timeout,work).await.map_err(|_|"Model discovery timed out.").and_then(|r|r).map_err(String::from);
        drop(stdin);
        if result.is_err() { let _=child.kill().await; return result; }
        // Reap asynchronously after the reply; the host gets its normal 12s shutdown allowance.
        tokio::spawn(async move {
            if tokio::time::timeout(Duration::from_secs(12),child.wait()).await.is_err() { let _ = child.kill().await; }
        });
        result
    }
}
impl DiscoveryIo for ModelIo {
    fn read(&self, path: &Path) -> Option<String> { std::fs::read_to_string(path).ok() }
    fn run(&self, probe: Probe) -> ProbeFuture<'_, ProbeReply> {
        Box::pin(async move {
            let mut child = match self.command(Path::new(&probe.bin)).args(&probe.args).spawn() { Ok(child)=>child, Err(_)=>return ProbeReply::default() };
            let stdout = child.stdout.take().unwrap();
            let stderr = child.stderr.take().unwrap();
            let work = async {
                let mut out = Vec::new(); let mut err = Vec::new();
                let (mut out_pipe, mut err_pipe) = (stdout.take(probe.max_stdout_bytes as u64+1), stderr.take(1024*1024+1));
                let (out_read,err_read) = tokio::join!(out_pipe.read_to_end(&mut out), err_pipe.read_to_end(&mut err));
                if out_read.is_err() || err_read.is_err() || out.len()>probe.max_stdout_bytes || err.len()>1024*1024 { return None; }
                let ok = child.wait().await.ok()?.success();
                Some(ProbeReply { stdout:ok.then(||String::from_utf8_lossy(&out).into()), stderr:String::from_utf8_lossy(&err).into() })
            };
            let result = tokio::time::timeout(Duration::from_millis(probe.timeout_ms),work).await.ok().flatten();
            if result.is_none() { let _ = child.kill().await; }
            result.unwrap_or_default()
        })
    }
    fn claude(&self, probe: ClaudeProbe) -> ProbeFuture<'_, Result<Vec<Value>,String>> {
        Box::pin(async move {
            if probe.bin.is_none() { return Err("Claude Code is not installed.".into()); }
            let answer = self.query(claude_host_query(&probe,&self.env),Duration::from_millis(probe.timeout_ms)).await?;
            claude_host_models(&answer)
        })
    }
}

#[cfg(all(test,unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    fn fixture(script: &str) -> (tempfile::TempDir,ModelIo,PathBuf) {
        let dir=tempfile::tempdir().unwrap(); let bin=dir.path().join("probe");
        std::fs::write(&bin,format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&bin,std::fs::Permissions::from_mode(0o700)).unwrap();
        let io=ModelIo {home:dir.path().into(),env:HashMap::new(),host:Some(bin.clone()),inert:false};
        (dir,io,bin)
    }
    #[tokio::test]
    async fn model_probe_refuses_nonzero_oversized_and_timed_out_output() {
        for (script,cap,deadline) in [("printf no; exit 1",100,1000),("printf 123456789",4,1000),("exec /bin/sleep 5",100,20)] {
            let (_dir,io,bin)=fixture(script);
            let reply=tokio::time::timeout(Duration::from_secs(2),io.run(Probe {bin:bin.to_string_lossy().into(),args:vec![],timeout_ms:deadline,max_stdout_bytes:cap,stdin_null:true})).await.unwrap();
            assert!(reply.stdout.is_none(),"{script}");
        }
    }
    #[tokio::test]
    async fn host_matches_reply_id_and_sends_the_models_query() {
        let (_dir,io,_bin)=fixture(r#"
IFS= read -r hello
IFS= read -r query
case "$hello" in *'"protocol":1'*) ;; *) exit 2;; esac
case "$query" in *'"kind":"models"'*) ;; *) exit 3;; esac
id=${query#*'"id":"'}
id=${id%%'"'*}
printf '%s\n' '{"t":"query.result","id":"other","ok":true,"models":["wrong"]}'
printf '{"t":"query.result","id":"%s","ok":true,"models":[]}\n' "$id"
"#);
        // A loaded machine can take a while to start the fixture shell: the deadline is a ceiling, not the wait.
        let rows=io.claude(ClaudeProbe {bin:Some("/fixture/claude".into()),cwd:io.home.clone(),timeout_ms:5000,setting_sources:vec![],strict_mcp_config:true,permission_mode:"default"}).await.unwrap();
        assert!(rows.is_empty());
    }
    #[tokio::test]
    async fn host_eof_and_deadline_are_bounded_errors() {
        for script in ["exit 0","exec /bin/sleep 5"] {
            let (_dir,io,_bin)=fixture(script);
            let result=tokio::time::timeout(Duration::from_secs(2),io.query(json!({"kind":"models"}),Duration::from_millis(30))).await.unwrap();
            assert!(result.is_err());
        }
    }
}

/// A file the engine probe may run: on Unix, one with an execute bit; elsewhere every file (ACH-393).
#[cfg(unix)]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}
#[cfg(not(unix))]
fn is_executable(_meta: &std::fs::Metadata) -> bool { true }

#[cfg(test)]
#[path = "ach560_models.rs"]
mod ach560_models;
