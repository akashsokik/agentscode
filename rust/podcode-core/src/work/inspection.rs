//! ACH-461: Work's listed checkouts, changes, diffs and explicit cleanup (server/work.ts).
//! No request may select an arbitrary folder/ref; cleanup rechecks the current view and losses.
use super::{git, text, worktrees, Project};
use podcode_core::{
    files::{self, ApiError},
    js,
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, ApiError>;
fn error(status: u16, message: &str) -> ApiError {
    ApiError::new(status, message)
}
fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
fn rows<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}
async fn read(args: &[&str], root: &Path) -> git::GitResult {
    git::read(args, root).await.unwrap_or(git::GitResult {
        ok: false,
        out: String::new(),
    })
}
async fn facts(project: &Project) -> Result<(super::Repo, Vec<text::Worktree>)> {
    super::facts(project)
        .await
        .ok()
        .flatten()
        .ok_or_else(|| error(409, "This project is not a Git repository."))
}
async fn checked_out(
    view: &Value,
    id: &str,
    repo: &super::Repo,
    trees: &[text::Worktree],
) -> Result<(String, String)> {
    let branch = rows(view, "inProgress")
        .iter()
        .find(|b| s(b, "folder") == id);
    let folder = branch.and_then(|b| {
        trees.iter().find(|w| {
            w.path == s(b, "folder")
                && w.branch.as_deref() == b.get("branch").and_then(Value::as_str)
        })
    });
    let (Some(branch), Some(folder)) = (branch, folder) else {
        return Err(error(
            404,
            "That branch is no longer in this project. Refresh Work.",
        ));
    };
    let common = read(
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        Path::new(&folder.path),
    )
    .await;
    let expected = read(
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        Path::new(&repo.root),
    )
    .await;
    if !common.ok
        || !expected.ok
        || text::real_or_self(Path::new(text::js_trim(&common.out)))
            != text::real_or_self(Path::new(text::js_trim(&expected.out)))
    {
        return Err(error(409, "That worktree has changed. Refresh Work."));
    }
    Ok((folder.path.clone(), s(branch, "branch").to_owned()))
}
pub async fn checkout(project: &Project, view: &Value, id: &str) -> Result<String> {
    let (repo, trees) = facts(project).await?;
    Ok(checked_out(view, id, &repo, &trees).await?.0)
}

struct Inspection {
    root: PathBuf,
    args: Vec<String>,
    basis: &'static str,
}
async fn inspection(project: &Project, view: &Value, kind: &str, id: &str) -> Result<Inspection> {
    if id.is_empty() || !["branch", "commit", "merge"].contains(&kind) {
        return Err(error(400, "Choose a branch or commit."));
    }
    let (repo, trees) = facts(project).await?;
    let flags = [
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-color",
    ];
    let mut args = vec![if kind == "branch" { "diff" } else { "show" }.to_string()];
    args.extend(flags.map(str::to_string));
    if kind == "branch" {
        let (folder, branch) = checked_out(view, id, &repo, &trees).await?;
        let root = PathBuf::from(folder);
        let dirty = read(
            &["status", "--porcelain", "-z", "--untracked-files=all"],
            &root,
        )
        .await;
        if !dirty.ok {
            return Err(error(409, "Could not read that worktree."));
        }
        if porcelain(&dirty.out)
            .iter()
            .any(|(status, path)| !dependency_link(&root, status, path))
        {
            args.push("HEAD".into());
            return Ok(Inspection {
                root,
                args,
                basis: "uncommitted",
            });
        }
        let branch = format!("refs/heads/{branch}");
        let base = read(
            &[
                "merge-base",
                &format!("refs/heads/{}", repo.default_branch),
                &branch,
            ],
            Path::new(&repo.root),
        )
        .await;
        if !base.ok {
            return Err(error(409, "Could not find this branch’s base."));
        }
        args.extend([text::js_trim(&base.out).to_owned(), branch]);
        return Ok(Inspection {
            root,
            args,
            basis: "branch",
        });
    }
    let hash = if kind == "commit" {
        rows(view, "graph").iter().find(|c| s(c, "hash") == id)
    } else {
        rows(view, "merged")
            .iter()
            .find(|m| s(m, "originalHash") == id)
    }
    .map(|v| s(v, "hash"))
    .filter(|h| !h.is_empty());
    let Some(hash) = hash else {
        return Err(error(
            404,
            if kind == "merge" {
                "This merge no longer has a separate commit after the history rewrite."
            } else {
                "That commit is no longer in this view. Refresh Work."
            },
        ));
    };
    args.extend(
        [
            "--format=",
            "--first-parent",
            "--diff-merges=first-parent",
            hash,
        ]
        .map(str::to_string),
    );
    Ok(Inspection {
        root: PathBuf::from(repo.root),
        args,
        basis: "commit",
    })
}
fn porcelain(out: &str) -> Vec<(String, String)> {
    let mut parts = out.split('\0');
    let mut files = Vec::new();
    while let Some(item) = parts.next() {
        if item.is_empty() {
            continue;
        }
        let status = text::js_trim(item.get(..2).unwrap_or(item));
        files.push((
            if status.is_empty() { "?" } else { status }.to_string(),
            item.get(3..).unwrap_or("").to_string(),
        ));
        if item.starts_with(['R', 'C']) {
            parts.next();
        }
    }
    files
}
fn dependency_link(root: &Path, status: &str, file: &str) -> bool {
    let file = Path::new(file);
    if status != "??"
        || !file
            .file_name()
            .is_some_and(|n| n == "node_modules" || n == ".venv")
    {
        return false;
    }
    let parent = file.parent().unwrap_or(Path::new(""));
    let Ok((_, parent)) = files::resolve_inside(root, &parent.to_string_lossy()) else {
        return false;
    };
    file.file_name().is_some_and(|name| {
        fs::symlink_metadata(parent.join(name)).is_ok_and(|m| m.file_type().is_symlink())
    })
}
fn untracked(root: &Path, name: &str) -> Result<Value> {
    let file = Path::new(name);
    let (_, parent) = files::resolve_inside(
        root,
        &file.parent().unwrap_or(Path::new("")).to_string_lossy(),
    )?;
    let full = parent.join(file.file_name().unwrap_or_default());
    let metadata =
        fs::symlink_metadata(&full).map_err(|_| error(404, "That file no longer exists."))?;
    if metadata.file_type().is_symlink() {
        let target = fs::read_link(&full).map_err(|_| error(404, "That file no longer exists."))?;
        return Ok(json!({"text":target.to_string_lossy(),"binary":false,"truncated":false}));
    }
    files::read_file(root, name)
}
async fn changed_files(inspect: &Inspection, count_untracked: bool) -> Result<Value> {
    let mut args: Vec<&str> = inspect.args.iter().map(String::as_str).collect();
    args.extend(["--numstat", "-z", "--"]);
    let result = read(&args, &inspect.root).await;
    if !result.ok {
        return Err(error(
            409,
            "Could not read these changes. Refresh Work and try again.",
        ));
    }
    let mut files = Vec::new();
    for entry in result.out.split('\0').filter(|s| !s.is_empty()) {
        let mut parts = entry.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let count = |s: &str| {
            if s == "-" {
                Some(0)
            } else if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
                s.parse::<u64>().ok()
            } else {
                None
            }
        };
        if let (Some(added), Some(removed)) = (count(added), count(removed)) {
            if !path.is_empty() {
                files.push(json!({"path":path,"added":added,"removed":removed,"status":""}));
            }
        }
    }
    let mut total = files.len();
    files.truncate(500);
    if inspect.basis == "uncommitted" {
        let status = read(
            &["status", "--porcelain", "-z", "--untracked-files=all"],
            &inspect.root,
        )
        .await;
        if !status.ok {
            return Err(error(409, "Could not read that worktree."));
        }
        let untracked_files: Vec<_> = porcelain(&status.out)
            .into_iter()
            .filter(|(status, path)| {
                status == "??" && !dependency_link(&inspect.root, status, path)
            })
            .collect();
        total += untracked_files.len();
        for (_, path) in untracked_files.into_iter().take(500 - files.len()) {
            let mut added = 0;
            if count_untracked {
                if let Ok(content) = untracked(&inspect.root, &path) {
                    let text = s(&content, "text");
                    if content["binary"] == false
                        && content["truncated"] == false
                        && !text.is_empty()
                    {
                        added = text.split('\n').count() - usize::from(text.ends_with('\n'));
                    }
                }
            }
            files.push(json!({"path":path,"status":"??","added":added,"removed":0}));
        }
    }
    Ok(json!({"files":files,"basis":inspect.basis,"truncated":total > 500}))
}
pub async fn changes(project: &Project, view: &Value, kind: &str, id: &str) -> Result<Value> {
    changed_files(&inspection(project, view, kind, id).await?, true).await
}
/// JSON for String.slice(0, limit), preserving a high surrogate cut in half at the boundary.
fn sliced_json(text: &str, limit: usize) -> String {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        if units + c.len_utf16() > limit {
            let mut quoted = js::stringify(&json!(&text[..at]));
            if units < limit {
                quoted.pop();
                quoted.push_str(&format!(
                    "\\u{:04x}\"",
                    0xd800 + ((c as u32 - 0x10000) >> 10)
                ));
            }
            return quoted;
        }
        units += c.len_utf16();
    }
    js::stringify(&json!(text))
}
pub async fn diff(
    project: &Project,
    view: &Value,
    kind: &str,
    id: &str,
    file: &str,
) -> Result<String> {
    let inspect = inspection(project, view, kind, id).await?;
    let changes = changed_files(&inspect, false).await?;
    let listed = rows(&changes, "files")
        .iter()
        .find(|f| s(f, "path") == file)
        .ok_or_else(|| error(404, "That file is not in these changes."))?;
    let mut truncated = false;
    let diff = if s(listed, "status") == "??" {
        let content = untracked(&inspect.root, file)?;
        truncated = content["truncated"] == true;
        let name = js::stringify(&json!(format!("b/{file}")));
        let text = s(&content, "text");
        if content["binary"] == true {
            format!("Binary files /dev/null and {name} differ\n")
        } else {
            let mut lines: Vec<&str> = text.split('\n').collect();
            if text.ends_with('\n') {
                lines.pop();
            }
            let count = if text.is_empty() { 0 } else { lines.len() };
            let body = if text.is_empty() {
                String::new()
            } else {
                lines
                    .iter()
                    .map(|line| format!("+{line}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            format!("--- /dev/null\n+++ {name}\n@@ -0,0 +1,{count} @@\n{body}\n")
        }
    } else {
        let mut args: Vec<&str> = inspect.args.iter().map(String::as_str).collect();
        args.extend(["--patch", "--", file]);
        let result = read(&args, &inspect.root).await;
        if !result.ok {
            return Err(error(
                409,
                "Could not read that diff. Refresh Work and try again.",
            ));
        }
        result.out
    };
    truncated |= js::length(&diff) > 400_000;
    Ok(format!(
        "{{\"path\":{},\"status\":{},\"diff\":{},\"truncated\":{truncated}}}",
        js::stringify(&json!(file)),
        js::stringify(&listed["status"]),
        sliced_json(&diff, 400_000)
    ))
}

/// The view passed here was just rebuilt by the sole Work writer, before this explicit removal.
pub async fn cleanup(project: &Project, fresh: &Value, request: &Value) -> Result<Value> {
    let (repo, _) = facts(project).await.map_err(|_| {
        ApiError::new(
            409,
            format!("{} is not a git repository.", js::js_string(&project.name)),
        )
    })?;
    let root = Path::new(&repo.root);
    let clean = &fresh["cleanup"];
    let force: HashSet<PathBuf> = rows(request, "forceFolders")
        .iter()
        .filter_map(Value::as_str)
        .map(|p| text::real_or_self(Path::new(p)))
        .collect();
    let (mut removed_folders, mut removed_branches, mut skipped) =
        (Vec::new(), Vec::new(), Vec::new());
    let skip =
        |out: &mut Vec<Value>, item: &str, why: &str| out.push(json!({"item":item,"why":why}));
    for raw in rows(request, "folders").iter().filter_map(Value::as_str) {
        let folder = rows(clean, "folders").iter().find(|f| {
            text::real_or_self(Path::new(s(f, "path"))) == text::real_or_self(Path::new(raw))
        });
        let Some(folder) = folder else {
            skip(&mut skipped, raw, "not on the cleanup list now");
            continue;
        };
        let path = s(folder, "path");
        let forced = force.contains(&text::real_or_self(Path::new(path)));
        if folder["dirty"] == true && !forced {
            skip(
                &mut skipped,
                path,
                "it has uncommitted changes; confirm it again to remove it",
            );
            continue;
        }
        if s(folder, "reason") == "missing" {
            if unregister_missing(root, Path::new(path)) {
                removed_folders.push(path.to_string());
            } else {
                skip(
                    &mut skipped,
                    path,
                    "could not find its record in the repository",
                );
            }
            continue;
        }
        if !worktrees::can_clean(Path::new(path)).await.unwrap_or(false) {
            skip(
                &mut skipped,
                path,
                "submodule worktrees require manual cleanup",
            );
            continue;
        }
        let status = read(
            &[
                "status",
                "--porcelain",
                "--untracked-files=normal",
                "--ignored",
            ],
            Path::new(path),
        )
        .await;
        if !status.ok {
            skip(&mut skipped, path, "could not verify its current changes");
            continue;
        }
        let now = worktrees::folder_changes(&status.out, Path::new(path));
        if worktrees::has_losses(&now) && !forced {
            skip(
                &mut skipped,
                path,
                "it has uncommitted or ignored files now; confirm it again to remove it",
            );
            continue;
        }
        let forced = worktrees::has_losses(&now)
            || now["untracked"].as_u64().unwrap_or(0) > 0
            || now["built"].as_u64().unwrap_or(0) > 0;
        let args = if forced {
            vec!["worktree", "remove", "--force", "--", path]
        } else {
            vec!["worktree", "remove", "--", path]
        };
        if git::cleanup(&args, root).await.is_ok_and(|r| r.ok) {
            removed_folders.push(path.to_string());
        } else {
            skip(&mut skipped, path, "git could not remove it");
        }
    }
    let after = text::parse_worktrees(
        &read(&["worktree", "list", "--porcelain", "-z"], root)
            .await
            .out,
    );
    for name in rows(request, "branches").iter().filter_map(Value::as_str) {
        let branch = rows(clean, "branches")
            .iter()
            .find(|b| s(b, "name") == name);
        if branch.is_none() || name == repo.default_branch || name.starts_with("backup/") {
            skip(&mut skipped, name, "not on the cleanup list now");
            continue;
        }
        if after.iter().any(|w| w.branch.as_deref() == Some(name)) {
            skip(&mut skipped, name, "still checked out in a folder");
            continue;
        }
        if git::cleanup(&["branch", "-D", "--", name], root)
            .await
            .is_ok_and(|r| r.ok)
        {
            removed_branches.push(name.to_string());
        } else {
            skip(&mut skipped, name, "git could not delete it");
        }
    }
    Ok(json!({"removed":{"folders":removed_folders,"branches":removed_branches},"skipped":skipped}))
}
fn unregister_missing(root: &Path, folder: &Path) -> bool {
    let admin = root.join(".git/worktrees");
    let Ok(names) = fs::read_dir(&admin) else {
        return false;
    };
    for entry in names.flatten() {
        let record = entry.path();
        let Ok(recorded) = fs::read_to_string(record.join("gitdir")) else {
            continue;
        };
        let recorded = Path::new(text::js_trim(&recorded))
            .parent()
            .unwrap_or(Path::new(""));
        if text::normalize(recorded) != text::normalize(folder) {
            continue;
        }
        if record.join("locked").exists() {
            return false;
        }
        return fs::remove_dir_all(record).is_ok();
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diff_json_preserves_utf16_truncation_and_escaping() {
        assert_eq!(sliced_json("a\u{1d11e}z", 2), "\"a\\ud834\"");
        assert_eq!(sliced_json("a\u{1d11e}z", 3), "\"a\u{1d11e}\"");
        assert_eq!(sliced_json("\"\n\\", 3), "\"\\\"\\n\\\\\"");
        assert_eq!(sliced_json("anything", 0), "\"\"");
    }
    #[test]
    fn porcelain_keeps_literal_names_and_consumes_rename_sources() {
        assert_eq!(
            porcelain("R  renamed\0old\0 M :!literal\0?? tab\tline\n\0"),
            vec![
                ("R".into(), "renamed".into()),
                ("M".into(), ":!literal".into()),
                ("??".into(), "tab\tline\n".into())
            ]
        );
    }
    #[tokio::test]
    async fn cleanup_git_rejects_other_commands_before_spawn() {
        for args in [
            vec!["worktree", "prune"],
            vec!["branch", "-D", "main"],
            vec!["worktree", "remove", "--force", "--force", "--", "x"],
            vec!["reset", "--hard"],
        ] {
            assert!(git::cleanup(&args, Path::new("/__not_a_repository__"))
                .await
                .is_err());
        }
    }
}
