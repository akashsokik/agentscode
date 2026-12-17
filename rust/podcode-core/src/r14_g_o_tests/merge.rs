//! ACH-554: mergeIssue.test.ts cases not already pinned by the native frozen replay.
use crate::merge_issue::{self, check, Checker, Git, Options};
use serde_json::{json, Value};
use std::{path::{Path, PathBuf}, process::Command, time::{Duration, Instant}};

fn environment() -> Vec<(String, String)> {
    std::env::vars().filter(|(k, _)| !crate::run_check::GIT_REPO_ENV.contains(&k.as_str())
        && (!k.starts_with("CARGO_") || k == "CARGO_HOME")
        && !matches!(k.as_str(), "PODCODE_HEAVY_HELD" | "PODCODE_HEAVY_DIR" | "PODCODE_MERGE_LOCK_TOKEN")).collect()
}

fn git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"])
        .args(args).current_dir(repo).env_clear().envs(environment()).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().into()
}

struct Fixture { _dir: tempfile::TempDir, root: PathBuf, repo: PathBuf, base: String, sha: String }
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let repo = root.join("repo");
        for p in [&repo, &root.join("tmp"), &root.join("logs")] { std::fs::create_dir(p).unwrap(); }
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "ACH-226 Test"]);
        git(&repo, &["config", "user.email", "ach-226@example.invalid"]);
        std::fs::write(repo.join("base.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]); git(&repo, &["commit", "-qm", "base"]);
        let base = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-qb", "feat/ACH-212"]);
        std::fs::write(repo.join("feature.txt"), "feature\n").unwrap();
        git(&repo, &["add", "."]); git(&repo, &["commit", "-qm", "feature"]);
        let sha = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-q", "main"]);
        Self { _dir: dir, root, repo, base, sha }
    }
    fn options(&self) -> Options {
        Options { repo: self.repo.clone(), branch: "feat/ACH-212".into(), sha: self.sha.clone(), issue_key: None,
            temp_root: Some(self.root.join("tmp")), lock_dir: None }
    }
    fn env(&self) -> Vec<(String, String)> {
        let mut env = environment();
        env.push(("PODCODE_HEAVY_DIR".into(), self.root.join("queue").display().to_string()));
        env
    }
    fn checker(&self) -> check::Npm { check::Npm { base_env: self.env(), timing: check::TIMING, log_dir: self.root.join("logs") } }
    fn manifest(&self, scripts: Value) {
        std::fs::write(self.repo.join("package.json"), json!({"name":"fixture","private":true,"scripts":scripts}).to_string()).unwrap();
    }
    fn commit(&self) { git(&self.repo, &["add", "."]); git(&self.repo, &["commit", "-qm", "fixture scripts"]); }
    fn unchanged(&self, base: &str) {
        assert_eq!(git(&self.repo, &["rev-parse", "HEAD"]), base);
        assert_eq!(git(&self.repo, &["worktree", "list", "--porcelain"]).lines().count(), 3);
        assert!(!self.repo.join(".git/podcode-merge.lock").exists());
    }
}

#[tokio::test]
async fn newly_introduced_contract_waits_for_each_check_on_the_pinned_tree() {
    let mut f = Fixture::new();
    git(&f.repo, &["checkout", "-q", "feat/ACH-212"]);
    f.manifest(json!({"test:contract":"node contract.mjs"})); f.commit();
    f.sha = git(&f.repo, &["rev-parse", "HEAD"]);
    git(&f.repo, &["checkout", "-q", "main"]);
    struct Checks<'a> { f: &'a Fixture, seen: std::cell::RefCell<Vec<String>> }
    impl Checker for Checks<'_> {
        async fn check(&self, name: &str, cwd: &Path, timeout: u64) -> Value {
            self.seen.borrow_mut().push(name.into());
            assert_eq!(timeout, 15 * 60_000);
            assert_eq!(git(&self.f.repo, &["rev-parse", "HEAD"]), self.f.base);
            assert!(cwd.join("feature.txt").exists());
            json!({"name":name,"exitCode":0,"log":format!("{name}.log")})
        }
    }
    let checks = Checks { f: &f, seen: Default::default() };
    let result = merge_issue::merge_issue(&f.options(), &Git { base_env: f.env() }, &checks).await.unwrap();
    assert_eq!(*checks.seen.borrow(), ["typecheck", "test", "test:contract"]);
    assert_eq!(result["checks"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect::<Vec<_>>(), *checks.seen.borrow());
    assert_eq!(git(&f.repo, &["rev-parse", "HEAD"]), result["mergeSha"].as_str().unwrap());
}

#[tokio::test]
async fn a_real_failing_contract_runs_in_heavy_and_names_the_failure() {
    let mut f = Fixture::new();
    git(&f.repo, &["checkout", "-q", "feat/ACH-212"]);
    std::fs::create_dir(f.repo.join("scripts")).unwrap();
    std::fs::create_dir_all(f.repo.join("tests/contract")).unwrap();
    std::fs::copy(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/heavy.mjs"), f.repo.join("scripts/heavy.mjs")).unwrap();
    f.manifest(json!({"typecheck":"node -e \"process.exit(0)\"","test":"node -e \"process.exit(0)\"",
        "test:contract":"node scripts/heavy.mjs suite -- node --test tests/contract/refusal.test.mjs"}));
    std::fs::write(f.repo.join("tests/contract/refusal.test.mjs"), r#"
import assert from 'node:assert/strict'; import test from 'node:test';
test('contract target is the isolated TS server', () => assert.equal(process.env.PODCODE_CONTRACT_TARGET, 'ts'));
test('contract runs inside a heavy suite slot', () => assert.ok(process.env.PODCODE_HEAVY_HELD.split(',').includes('suite')));
test('comms rejects a forged token', () => assert.equal(200, 401));
"#).unwrap();
    f.commit(); f.sha = git(&f.repo, &["rev-parse", "HEAD"]);
    git(&f.repo, &["checkout", "-q", "main"]);
    let mut checks = f.checker();
    checks.base_env.retain(|(k, _)| k != "PODCODE_CONTRACT_TARGET");
    checks.base_env.push(("PODCODE_CONTRACT_TARGET".into(), "url".into()));
    let error = merge_issue::merge_issue(&f.options(), &Git { base_env: f.env() }, &checks).await.unwrap_err();
    assert!(error.contains("test:contract failed in the pinned merge worktree"), "{error}");
    assert!(error.contains("comms rejects a forged token"), "{error}");
    let log = error.split_once(" Log: ").unwrap().1;
    assert!(!log.is_empty());
    let text = std::fs::read_to_string(log).unwrap();
    for (n, name) in [(1,"contract target is the isolated TS server"), (2,"contract runs inside a heavy suite slot")] {
        assert!(text.contains(&format!("ok {n} - {name}")) || text.contains(&format!("✔ {name}")), "{text}");
    }
    f.unchanged(&f.base);
}

#[tokio::test]
async fn pending_desktop_build_variables_are_removed_from_both_real_merge_checks() {
    let f = Fixture::new();
    let seen = f.root.join("seen.jsonl");
    std::fs::write(f.repo.join("record.cjs"), format!(
        "require('fs').appendFileSync({}, JSON.stringify({{check:process.argv[2],newBuild:process.env.PODCODE_NEW_BUILD??null,prev:process.env.PODCODE_PREV??null}})+'\\n');", json!(seen))).unwrap();
    f.manifest(json!({"typecheck":"node record.cjs typecheck","test":"node record.cjs test"})); f.commit();
    let mut checks = f.checker();
    checks.base_env.retain(|(k,_)| !matches!(k.as_str(),"PODCODE_NEW_BUILD"|"PODCODE_PREV"));
    checks.base_env.extend([("PODCODE_NEW_BUILD".into(),"/tmp/pending-build".into()),("PODCODE_PREV".into(),"/tmp/previous-build".into())]);
    let clean = check::merge_check_env(&checks.base_env);
    assert!(!clean.iter().any(|(k,_)| k == "PODCODE_NEW_BUILD"));
    assert!(!clean.iter().any(|(k,_)| k == "PODCODE_PREV"));
    merge_issue::merge_issue(&f.options(), &Git { base_env: f.env() }, &checks).await.unwrap();
    let rows:Vec<Value> = std::fs::read_to_string(seen).unwrap().lines().map(|s|serde_json::from_str(s).unwrap()).collect();
    assert_eq!(rows,json!([{"check":"typecheck","newBuild":null,"prev":null},{"check":"test","newBuild":null,"prev":null}]).as_array().unwrap().clone());
}

#[tokio::test]
async fn timed_out_merge_keeps_main_and_reports_the_deadline() {
    let f = Fixture::new();
    f.manifest(json!({"typecheck":"node -e \"setTimeout(()=>{},60000)\"","test":"node -e \"\""})); f.commit();
    let base = git(&f.repo,&["rev-parse","HEAD"]);
    let mut checks = f.checker(); checks.timing.timeout_ms = 500;
    let error = merge_issue::merge_issue(&f.options(), &Git { base_env:f.env() }, &checks).await.unwrap_err();
    assert!(regex::Regex::new(r"^typecheck timed out after 0\.5 s in the pinned merge worktree and was stopped\. Log: \S+$").unwrap().is_match(&error),"{error}");
    let log=std::fs::read_to_string(error.split_once(" Log: ").unwrap().1).unwrap();
    assert!(regex::Regex::new(r"^\[merge gate\] typecheck: exit code \S+(, signal SIGTERM)?; stopped after 0\.5 s; started \d{4}-[^;]+, ended \d{4}-[^;]+\.$").unwrap().is_match(log.lines().last().unwrap()),"{log}");
    assert_eq!(git(&f.repo,&["rev-parse","HEAD"]),base);
}

#[tokio::test]
async fn a_passing_real_cargo_merge_runs_tests_and_clippy_before_moving_main() {
    let dir = tempfile::tempdir().unwrap(); let root=dir.path().canonicalize().unwrap();
    let repo=root.join("repo"); for p in [&repo,&root.join("tmp"),&root.join("logs")] { std::fs::create_dir(p).unwrap(); }
    let output=Command::new("node").arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/merge_issue/cargo-fixture.mjs"))
        .arg(&repo).env_clear().envs(environment()).output().unwrap();
    assert!(output.status.success(),"{}",String::from_utf8_lossy(&output.stderr));
    let fixture:Value=serde_json::from_slice(&output.stdout).unwrap();
    let mut env=environment(); env.push(("PODCODE_HEAVY_DIR".into(),root.join("queue").display().to_string()));
    let options=Options {repo:repo.clone(),branch:fixture["branch"].as_str().unwrap().into(),sha:fixture["sha"].as_str().unwrap().into(),issue_key:Some("ACH-423".into()),temp_root:Some(root.join("tmp")),lock_dir:None};
    let checks=check::Npm {base_env:env.clone(),timing:check::TIMING,log_dir:root.join("logs")};
    let result=merge_issue::merge_issue(&options,&Git {base_env:env},&checks).await.unwrap();
    assert_eq!(result["checks"].as_array().unwrap().iter().map(|c|json!([c["name"],c["exitCode"]])).collect::<Vec<_>>(),vec![json!(["typecheck",0]),json!(["test",0]),json!(["test:rust",0]),json!(["lint:rust",0])]);
    let log=std::fs::read_to_string(result["checks"][2]["log"].as_str().unwrap()).unwrap();
    assert!(log.contains("test greets_from_outside ... ok"),"{log}");
    assert_eq!(git(&repo,&["rev-parse","HEAD"]),result["mergeSha"].as_str().unwrap());
}

#[cfg(unix)]
#[test]
fn pushguard_distinguishes_shared_checkout_git_c_and_linked_worktrees() {
    let f=Fixture::new(); let hooks=f.root.join("hooks");
    crate::pushguard::Guard {dir:hooks.clone(),url:"http://127.0.0.1:1".into(),real_git:"/usr/bin/git".into(),merge_lock:true}.install().unwrap();
    std::fs::write(f.repo.join(".git/podcode-merge.lock"),format!("someone-else\n{}\n",std::process::id())).unwrap();
    let env=crate::pushguard::guard_env(&f.env(),Some(&hooks));
    for (cwd,args) in [(&f.repo,vec!["checkout","feat/ACH-212"]),(&f.root,vec!["-C",f.repo.to_str().unwrap(),"checkout","feat/ACH-212"])] {
        let out=Command::new(hooks.join("bin/git")).args(args).current_dir(cwd).env_clear().envs(env.clone()).output().unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains("shared checkout is locked during verified merge"),"{}",String::from_utf8_lossy(&out.stderr));
    }
    let linked=f.root.join("linked"); git(&f.repo,&["worktree","add","--detach",linked.to_str().unwrap(),"main"]);
    let out=Command::new(hooks.join("bin/git")).args(["checkout","--detach","HEAD"]).current_dir(linked).env_clear().envs(env).output().unwrap();
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stderr));
    assert_eq!(git(&f.repo,&["branch","--show-current"]),"main");
}

fn scripted(body:&str)->(tempfile::TempDir,PathBuf,Vec<(String,String)>) {
    let dir=tempfile::tempdir().unwrap(); let root=dir.path().canonicalize().unwrap();
    std::fs::create_dir(root.join("logs")).unwrap();
    std::fs::write(root.join("package.json"),json!({"name":"fixture","private":true,"scripts":{"test":"node check.mjs"}}).to_string()).unwrap();
    std::fs::write(root.join("check.mjs"),body).unwrap();
    (dir,root,environment())
}

#[tokio::test(flavor="current_thread")]
async fn queue_and_running_clocks_preserve_original_thresholds_and_notes() {
    let queued="process.stderr.write('[heavy] waiting for a suite slot (2 of 2 running, 1 ahead); agents\\\' heavy jobs take turns (ACH-165).\\n');";
    let slot="process.stderr.write('[heavy] got a suite slot after 4s; running npm now.\\n');";
    for (body,timeout,queue,code,needle) in [
        (format!("{queued} setTimeout(()=>{{{slot} process.exit(0)}},4000)"),2000,60000,0,"for a heavy-job slot"),
        (format!("{queued} setTimeout(()=>{{{slot} setTimeout(()=>process.exit(0),4000)}},300)"),8000,2500,0,"for a heavy-job slot"),
        (format!("{queued} setTimeout(()=>{{}},60000)"),60000,600,124,"stopped after 0.6 s waiting for a heavy-job slot"),
        ("process.exit(3)".into(),60000,60000,3,"test: exit code 3; started "),
    ] {
        let (_dir,root,env)=scripted(&body);
        let timing=check::Timing {timeout_ms:timeout,queue_max_ms:queue,late_ms:5000,grace_ms:30000,drain_ms:10000};
        let result=check::run_merge_check("test",&root,timing,&env,&root.join("logs")).await;
        let log=std::fs::read_to_string(result["log"].as_str().unwrap()).unwrap();
        assert_eq!(result["exitCode"],code,"{log}"); assert!(log.lines().last().unwrap().contains(needle),"{log}");
        if code==124 {assert_eq!(result["failure"],"test never started in the pinned merge worktree: it waited 0.6 s for a heavy-job slot while other suites or builds ran (ACH-165).");}
        if code==3 {assert_eq!(result["failure"],"test failed in the pinned merge worktree: it exited with code 3 and named no failing test.");}
    }
}

#[cfg(unix)]
#[tokio::test(flavor="current_thread")]
async fn output_left_in_or_outside_the_process_group_does_not_change_the_exit_code() {
    for detached in [false,true] {
        let (_dir,root,env)=scripted(&format!("import {{spawn}} from 'node:child_process'; import fs from 'node:fs'; const left=spawn('sleep',['25'],{{stdio:'inherit',detached:{detached}}});fs.writeFileSync('left.pid',String(left.pid));left.unref();process.exit(0)"));
        let start=Instant::now();
        let result=check::run_merge_check("test",&root,check::Timing {drain_ms:500,..check::TIMING},&env,&root.join("logs")).await;
        let pid:i32=std::fs::read_to_string(root.join("left.pid")).unwrap().parse().unwrap();
        struct Cleanup(i32); impl Drop for Cleanup {fn drop(&mut self){unsafe {libc::kill(self.0,libc::SIGKILL);}}}
        let _cleanup=Cleanup(pid);
        let log=std::fs::read_to_string(result["log"].as_str().unwrap()).unwrap();
        assert_eq!(result["exitCode"],0,"{log}"); assert!(start.elapsed()<Duration::from_secs(20));
        assert!(log.lines().last().unwrap().ends_with("; what it left running still held its output 0.5 s after it exited, and was stopped."),"{log}");
        if !detached {
            let deadline=Instant::now()+Duration::from_secs(2);
            while unsafe{libc::kill(pid,0)}==0 && Instant::now()<deadline {tokio::time::sleep(Duration::from_millis(20)).await;}
            assert_ne!(unsafe{libc::kill(pid,0)},0,"the leftover in npm's group was stopped");
        }
    }
}

#[cfg(unix)]
#[tokio::test(flavor="current_thread")]
async fn stalled_runtime_preserves_finished_checks_including_a_full_output_pipe() {
    let stalled_line = regex::Regex::new(r"^\[merge gate\] test: exit code 0; started \d{4}-.*; a timer fired [\d.]+ s late \(PodCode was stalled\), so the check had 30 s more\.$").unwrap();
    for large in [false,true] {
        let body=if large {"process.stdout.write('x'.repeat(256*1024)+'\\n',()=>process.exit(0))"}else{"process.exit(0)"};
        let (_dir,root,env)=scripted(&format!("import fs from 'node:fs';fs.writeFileSync('started','');{body}"));
        let logs=root.join("logs");
        let timing=check::Timing {timeout_ms:400,queue_max_ms:60000,late_ms:500,grace_ms:30000,drain_ms:10000};
        let blocked_root=root.clone();
        let block=tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let start=Instant::now();
            while (!blocked_root.join("started").exists() || start.elapsed()<Duration::from_millis(1300)) && start.elapsed()<Duration::from_secs(15) {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(blocked_root.join("started").exists(),"the check child actually ran while the runtime was blocked");
        });
        let result=check::run_merge_check("test",&root,timing,&env,&logs).await;
        block.await.unwrap();
        let log=std::fs::read_to_string(result["log"].as_str().unwrap()).unwrap();
        assert_eq!(result["exitCode"],0,"{log}");
        assert!(stalled_line.is_match(log.lines().last().unwrap()),"{}",log.lines().last().unwrap());
    }
}
