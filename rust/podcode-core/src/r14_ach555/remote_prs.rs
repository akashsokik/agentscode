//! ACH-555: remote PR/usage route boundaries and native project-repository ownership.
use podcode_core::remote_routes::{LOCAL_ONLY_ROUTES, REMOTE_ROUTES};
#[test]
fn prs_and_usage_are_remote_read_only_but_machine_routes_stay_local() {
    for route in [
        "GET /api/github/prs",
        "GET /api/github/prs/detail",
        "GET /api/usage/:engine",
        "POST /api/usage/:engine/refresh",
    ] {
        assert!(REMOTE_ROUTES.contains(&route));
        assert!(!LOCAL_ONLY_ROUTES.iter().any(|(key, _)| *key == route));
    }
    for route in [
        "GET /api/machines/:id/prs",
        "GET /api/machines/:id/prs/detail",
        "GET /api/machines/:id/usage/:engine",
        "POST /api/machines/:id/usage/:engine/refresh",
    ] {
        assert!(LOCAL_ONLY_ROUTES.iter().any(|(key, _)| *key == route));
    }
    assert_eq!(
        REMOTE_ROUTES
            .iter()
            .filter(|r| r.contains("/api/github") && !r.starts_with("GET "))
            .count(),
        0
    );
}
#[tokio::test]
async fn project_repo_uses_existing_project_folders_github_remotes_and_case_insensitive_names() {
    let root = tempfile::tempdir().unwrap();
    let paths: Vec<_> = ["app", "gone", "local"]
        .iter()
        .map(|n| root.path().join(n))
        .collect();
    for p in [&paths[0], &paths[2]] {
        std::fs::create_dir(p).unwrap();
        let output = std::process::Command::new("git")
            .args(["init", "-q"])
            .arg(p)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env_remove("GIT_CONFIG_COUNT")
            .output()
            .unwrap();
        assert!(output.status.success());
    }
    let result = std::process::Command::new("git")
        .current_dir(&paths[0])
        .args([
            "remote",
            "add",
            "origin",
            "https://github.com/okikorg/app.git",
        ])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env_remove("GIT_CONFIG_COUNT")
        .output()
        .unwrap();
    assert!(result.status.success());
    for (repo, want) in [
        ("okikorg/app", true),
        ("OKIKORG/APP", true),
        ("okikorg/gone", false),
        ("someone/else", false),
        ("", false),
    ] {
        assert_eq!(
            crate::prs::is_project_repo(paths.clone(), repo).await,
            want,
            "{repo}"
        );
    }
}
