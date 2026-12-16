// The same fresh index and warm-cache workloads as issueLinksStall.test.ts.
// Inject only the git reads. The index, range cache and RefMentions are real.
use super::*;
use sha1::{Digest, Sha1};
use std::time::{Duration, Instant};

fn hash(text: &str) -> String {
    format!("{:x}", Sha1::digest(text.as_bytes()))
}

fn backlog() -> String {
    let rows: Vec<_> = (1..=2000)
        .map(|i| {
            json!({
                "id": format!("i{i}"), "key": format!("ACH-{i}"), "title": format!("Issue {i}"),
                "text": "", "projectId": "p1", "status": "todo", "priority": "none", "labels": [],
                "branch": ((i-1) % 50 == 0).then(|| format!("work-{i}")),
                "activity": [], "createdAt": 1, "updatedAt": 1
            })
        })
        .collect();
    serde_json::to_string(&rows).unwrap()
}

struct Repo {
    tips: indexmap::IndexMap<String, String>,
    logs: HashMap<String, String>,
    reads: usize,
}

impl Repo {
    fn new(branches: usize, steps: usize, stride: usize) -> Self {
        let mut tips = indexmap::IndexMap::from([("main".into(), hash("main"))]);
        let mut logs = HashMap::new();
        for b in 1..=branches {
            let key = b * stride;
            let tip = hash(&format!("tip{b}"));
            tips.insert(format!("feat/ACH-{key}-part"), tip.clone());
            let log = (0..steps)
                .map(|c| {
                    format!(
                        "{}\x1f{}\x1fAda Lovelace\x1fACH-{key}: step {c}, per ACH-D{}\n\nAlso ACH-{}.\x1e",
                        hash(&format!("c{b}-{c}")), 1_790_000_000 + c, c + 1, key + 1
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            logs.insert(tip, log);
        }
        Self {
            tips,
            logs,
            reads: 0,
        }
    }

    async fn index(&mut self, links: &mut IssueLinks, file: &str) {
        let project = LinkProject {
            id: "p1".into(),
            path: "/nowhere".into(),
            code: Some("ACH".into()),
        };
        // The route materializes one snapshot. The index only gets its borrowed slice.
        let mut issue_reads = 0;
        let issues = issue_snapshot(|| {
            issue_reads += 1;
            Ok(serde_json::from_str(file).unwrap())
        })
        .unwrap();
        let mut listings = 0;
        links
            .index_commits(
                &project,
                "main",
                &[],
                &issues,
                async |args: &[&str], _: &Path| {
                    let out = match args[0] {
                        "for-each-ref" => {
                            listings += 1;
                            self.tips
                                .iter()
                                .map(|(k, v)| format!("{k}\x1f{v}"))
                                .collect::<Vec<_>>()
                                .join("\n")
                        }
                        "log" => {
                            self.reads += 1;
                            self.logs[args[3]].clone()
                        }
                        _ => panic!("unexpected git call {args:?}"),
                    };
                    Ok(git::GitResult { ok: true, out })
                },
            )
            .await;
        assert_eq!(issue_reads, 1);
        assert_eq!(listings, 1);
    }
}

#[tokio::test]
async fn fresh_index_scans_one_snapshot_with_branch_keys_first() {
    let file = backlog();
    let mut repo = Repo::new(150, 30, 7);
    let mut best = Duration::MAX;
    for run in 0..=5 {
        let mut links = IssueLinks::new("/nowhere".into());
        let start = Instant::now();
        repo.index(&mut links, &file).await;
        let elapsed = start.elapsed();
        if run > 0 {
            best = best.min(elapsed);
        }
        let rows = links.mentions.indexed_commits("p1");
        assert_eq!(rows.len(), 4500);
        let first = rows.iter().find(|r| r.hash == hash("c1-0")).unwrap();
        assert_eq!(first.branch, "feat/ACH-7-part");
        assert_eq!(first.issue_keys, ["ACH-7", "ACH-8"]);
    }
    eprintln!("ACH-404 best fresh index of five: {best:?}");
    if !cfg!(debug_assertions) {
        assert!(best < Duration::from_millis(100), "{best:?}");
    }
}

#[tokio::test]
async fn all_325_ranges_survive_until_a_branch_moves_or_leaves() {
    let file = backlog();
    let mut repo = Repo::new(325, 1, 1);
    let mut links = IssueLinks::new("/nowhere".into());
    repo.index(&mut links, &file).await;
    assert_eq!(repo.reads, 325);
    repo.index(&mut links, &file).await;
    assert_eq!(repo.reads, 325);
    assert_eq!(links.mentions.indexed_commits("p1").len(), 325);

    let moved = hash("moved");
    repo.logs.insert(
        moved.clone(),
        format!("{}\x1f1790000000\x1fAda\x1fstep\x1e", hash("new")),
    );
    repo.tips.insert("feat/ACH-1-part".into(), moved);
    let old = repo.tips.shift_remove("feat/ACH-2-part").unwrap();
    repo.index(&mut links, &file).await;
    assert_eq!(repo.reads, 326);
    assert_eq!(links.mentions.indexed_commits("p1").len(), 324);
    repo.tips.insert("feat/ACH-2-part".into(), old);
    repo.index(&mut links, &file).await;
    assert_eq!(repo.reads, 327);
}
