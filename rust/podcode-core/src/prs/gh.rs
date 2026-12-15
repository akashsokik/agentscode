//! Read-only argument arrays and process limits from server/github.ts and projects.ts.

use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

const LIST_FIELDS: &str = "number,title,author,headRefName,isDraft,state,reviewDecision,updatedAt,mergedAt,mergeCommit,url,statusCheckRollup,reviews,body";
const DETAIL_FIELDS: &str = "files,commits,createdAt,baseRefName,additions,deletions,changedFiles";

pub(super) fn valid_repo(repo: &str) -> bool {
    let parts: Vec<_> = repo.split('/').collect();
    parts.len() == 2
        && parts.iter().all(|p| {
            !p.is_empty()
                && !matches!(*p, "." | "..")
                && p.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        })
}

pub(crate) fn repo_from_remote(remote: &str) -> Option<String> {
    let trimmed = remote.trim();
    let (_, suffix) = trimmed.rsplit_once("github.com")?;
    let path = suffix
        .strip_prefix(':')
        .or_else(|| suffix.strip_prefix('/'))?
        .strip_suffix('/')
        .unwrap_or(&suffix[1..]);
    let repo = path.strip_suffix(".git").unwrap_or(path);
    valid_repo(repo).then(|| repo.to_string())
}

pub(super) fn list_args(repo: &str, merged: bool) -> Vec<String> {
    [
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        if merged { "merged" } else { "open" },
        "--limit",
        if merged { "20" } else { "40" },
        "--json",
        LIST_FIELDS,
    ]
    .into_iter()
    .map(str::to_string)
    .collect()
}

pub(super) fn detail_args(repo: &str, number: u64) -> Vec<String> {
    [
        "pr",
        "view",
        &number.to_string(),
        "--repo",
        repo,
        "--json",
        DETAIL_FIELDS,
    ]
    .into_iter()
    .map(str::to_string)
    .collect()
}

pub(super) struct Failure {
    pub message: String,
    pub fatal: bool,
}

enum ProcessError {
    Missing,
    Timeout,
    Failed(String),
    Unknown,
}

async fn capped(stream: impl AsyncRead + Unpin, cap: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    stream.take(cap as u64 + 1).read_to_end(&mut bytes).await?;
    if bytes.len() > cap {
        return Err(io::Error::other("output cap exceeded"));
    }
    Ok(bytes)
}

async fn output(
    mut command: Command,
    budget: Duration,
    cap: usize,
) -> Result<String, ProcessError> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                ProcessError::Missing
            } else {
                ProcessError::Unknown
            }
        })?;
    let stdout = child.stdout.take().ok_or(ProcessError::Unknown)?;
    let stderr = child.stderr.take().ok_or(ProcessError::Unknown)?;
    let result = tokio::time::timeout(budget, async {
        tokio::try_join!(child.wait(), capped(stdout, cap), capped(stderr, cap))
    })
    .await;
    match result {
        Ok(Ok((status, stdout, stderr))) => {
            if status.success() {
                Ok(String::from_utf8_lossy(&stdout).into_owned())
            } else {
                Err(ProcessError::Failed(
                    String::from_utf8_lossy(&stderr).into_owned(),
                ))
            }
        }
        other => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            // execFile marks output-cap kills as killed too; runGh uses its timeout wording.
            let capped =
                matches!(&other, Ok(Err(error)) if error.to_string() == "output cap exceeded");
            Err(if other.is_err() || capped {
                ProcessError::Timeout
            } else {
                ProcessError::Unknown
            })
        }
    }
}

/// None is an OS-specific failure: lists decline; an owned detail retains its 500 response.
pub(super) async fn run(args: &[String]) -> Option<Result<String, Failure>> {
    let mut command = Command::new("gh");
    command
        .args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1");
    let failure = match output(command, Duration::from_secs(20), 64 * 1024 * 1024).await {
        Ok(out) => return Some(Ok(out)),
        Err(ProcessError::Missing) => Failure { message: "The GitHub CLI (gh) is not installed on this machine. The user can install it and run `gh auth login`.".into(), fatal: true },
        Err(ProcessError::Timeout) => Failure { message: "gh took longer than 20s and was stopped.".into(), fatal: false },
        Err(ProcessError::Failed(stderr)) => {
            let fallback = format!("Command failed: gh {}\n", args.join(" "));
            let text = if stderr.trim().is_empty() { fallback.as_str() } else { stderr.trim() };
            let lower = text.to_lowercase();
            if ["gh auth login", "not logged in", "authentication"].iter().any(|phrase| lower.contains(phrase)) {
                Failure { message: "gh is not logged in. The user can run `gh auth login`.".into(), fatal: true }
            } else {
                // JS slice counts UTF-16 units. Non-ASCII truncation stays TS's responsibility.
                if !text.is_ascii() && text.encode_utf16().count() > 500 { return None; }
                Failure { message: format!("gh failed: {}", text.chars().take(500).collect::<String>()), fatal: false }
            }
        }
        Err(ProcessError::Unknown) => return None,
    };
    Some(Err(failure))
}

pub(crate) async fn repo_of(path: &Path) -> Option<String> {
    let mut command = Command::new("git");
    command
        .args(["remote", "get-url", "origin"])
        .current_dir(path);
    for name in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
    ] {
        command.env_remove(name);
    }
    let remote = output(command, Duration::from_secs(5), 16 * 1024 * 1024)
        .await
        .ok()?;
    repo_from_remote(&remote)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_parsing_and_arguments_match_typescript() {
        for remote in [
            "git@github.com:owner/repo.git",
            "https://github.com/owner/repo.git/",
            "ssh://git@github.com/owner/repo",
            "  https://github.com/owner/repo\n",
        ] {
            assert_eq!(repo_from_remote(remote).as_deref(), Some("owner/repo"));
        }
        assert_eq!(
            repo_from_remote("https://github.com/org/.github.git").as_deref(),
            Some("org/.github")
        );
        for remote in [
            "https://github.com/../repo",
            "https://github.com/owner/..",
            "https://gitlab.com/owner/repo",
            "https://github.com/owner/repo?x=y",
        ] {
            assert!(repo_from_remote(remote).is_none());
        }
        assert_eq!(
            list_args("o/r", false),
            [
                "pr",
                "list",
                "--repo",
                "o/r",
                "--state",
                "open",
                "--limit",
                "40",
                "--json",
                LIST_FIELDS
            ]
        );
        assert_eq!(list_args("o/r", true)[7], "20");
        for merged in [false, true] {
            let args = list_args("o/r", merged);
            assert!(crate::core_runtime::gh_tools::gh_allowed(&args));
            assert!(args.last().unwrap().split(',').any(|field| field == "mergeCommit"));
        }
        assert_eq!(
            detail_args("o/r", 57),
            ["pr", "view", "57", "--repo", "o/r", "--json", DETAIL_FIELDS]
        );
    }

    #[tokio::test]
    async fn caps_output_instead_of_allocating_an_unbounded_buffer() {
        assert!(capped(&b"12345"[..], 4).await.is_err());
        assert_eq!(capped(&b"1234"[..], 4).await.unwrap(), b"1234");
    }

    /// tests/prRepoPattern.test.ts:14-18 (R14-E3b, ACH-541): the detail's repo is owner/name in
    /// GitHub's characters, no part exactly "." or "..". isDetailRepo is valid_repo here
    /// (prs.rs is_detail_repo); the original's non-text inputs (undefined, null, 7, a list) cannot
    /// reach it: the route reads the repo from the query string (prs.rs Ask::Detail).
    #[test]
    fn the_details_repo_owner_name_in_githubs_characters_no_part_exactly_dot_or_dot_dot() {
        for good in ["okikorg/app", "OkikOrg/App", "o-r/r_s", "a.b/c.d", "me/app.js", "me/app..old", "okikorg/.github", "me/...x", "me/..x"] {
            assert!(valid_repo(good), "{good}");
            assert!(crate::prs::is_detail_repo(good), "{good}");
        }
        for bad in ["../x", "x/..", "./x", "x/.", "../..", "..", ".", "okikorg", "a/b/c", "", "a b/c", "a/b;rm", "/x", "x/"] {
            assert!(!valid_repo(bad), "{bad}");
            assert!(!crate::prs::is_detail_repo(bad), "{bad}");
        }
    }

    /// tests/prRepoPattern.test.ts:20-30: gh never takes a "." or ".." part, and a remote that names
    /// one is no GitHub repo; a ".github" repo still reads. TypeScript's ghArgs threw GhError for such
    /// a repo; here the argument builders take only a repo valid_repo passed (the route's Ask and
    /// repo_from_remote both check it), so the guard is asserted where it lives.
    #[test]
    fn gh_never_takes_a_dot_or_dot_dot_part_and_a_remote_that_names_one_is_no_github_repo() {
        for bad in ["../x", "x/..", "./x", "x/.", "../.."] {
            assert!(!valid_repo(bad), "{bad}: no gh arguments are built for it");
        }
        assert_eq!(list_args("okikorg/.github", false)[..5], ["pr", "list", "--repo", "okikorg/.github", "--state"]);
        assert_eq!(repo_from_remote("git@github.com:../x.git"), None);
        assert_eq!(repo_from_remote("https://github.com/okikorg/../x"), None);
        assert_eq!(repo_from_remote("git@github.com:okikorg/app.git").as_deref(), Some("okikorg/app"));
        assert_eq!(repo_from_remote("https://github.com/okikorg/.github").as_deref(), Some("okikorg/.github"));
    }
}
