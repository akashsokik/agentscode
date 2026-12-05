//! The Work graph's lanes (shared/graph.ts `layoutGraph`, ACH-D18), ported line for line: commits newest
//! first; each sits in the lane of the first line reaching it (or a free lane for a tip); its first
//! parent goes on in that lane; a merge's other parents join a line already heading there, else take
//! the lowest free lane. With a main key, main's own line keeps lane 0, which nothing else takes.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// A commit as the layout sees it: its hash, parents, the lane key it opens or sits in, and the key of
/// the branch a merge brought in (the colour of the lines to its other parents).
pub struct Input {
    pub hash: String,
    pub parents: Vec<String>,
    pub key: Option<String>,
    pub merge_key: Option<String>,
}

pub struct Row {
    pub lane: usize,
    pub key: Option<String>,
}

pub struct Edge {
    pub from: usize,
    pub from_lane: usize,
    pub lane: usize,
    pub to: usize,
    pub to_lane: usize,
    pub key: Option<String>,
}

impl Edge {
    /// As TypeScript writes it: `{ from, fromLane, lane, to, toLane, key }`.
    pub fn to_json(&self) -> Value {
        json!({ "from": self.from, "fromLane": self.from_lane, "lane": self.lane, "to": self.to, "toLane": self.to_lane, "key": self.key })
    }
}

pub struct Layout {
    pub rows: Vec<Row>,
    pub edges: Vec<Edge>,
    pub lanes: usize,
}

struct Line {
    target: String,
    lane: usize,
    from_row: usize,
    from_lane: usize,
    key: Option<String>,
}

pub fn layout(commits: &[Input], main_key: Option<&str>) -> Layout {
    let mut rows = Vec::new();
    let mut edges = Vec::new();
    let mut open: Vec<Line> = Vec::new();
    let mut width = 0;
    let index: HashMap<&str, usize> = commits.iter().enumerate().map(|(i, c)| (c.hash.as_str(), i)).collect();
    let reserved = main_key.is_some();
    let lowest_free = |taken: &HashSet<usize>, main: bool| {
        let mut lane = if reserved && !main { 1 } else { 0 };
        while taken.contains(&lane) {
            lane += 1;
        }
        lane
    };

    for (row, commit) in commits.iter().enumerate() {
        let (arriving, going): (Vec<Line>, Vec<Line>) = open.drain(..).partition(|l| l.target == commit.hash);
        let busy: HashSet<usize> = going.iter().map(|l| l.lane).collect();
        let is_main = reserved && commit.key.as_deref() == main_key;
        let lane = if is_main && !busy.contains(&0) {
            0
        } else if !arriving.is_empty() {
            arriving.iter().map(|l| l.lane).min().unwrap_or(0)
        } else {
            lowest_free(&busy, is_main)
        };
        let key = commit
            .key
            .clone()
            .or_else(|| arriving.iter().find(|l| l.lane == lane).and_then(|l| l.key.clone()))
            .or_else(|| arriving.first().and_then(|l| l.key.clone()));
        rows.push(Row { lane, key: key.clone() });
        width = width.max(lane + 1);
        for l in &arriving {
            edges.push(Edge { from: l.from_row, from_lane: l.from_lane, lane: l.lane, to: row, to_lane: lane, key: l.key.clone() });
        }

        let mut next = going;
        let mut taken: HashSet<usize> = busy;
        taken.insert(lane);
        for (i, parent) in commit.parents.iter().enumerate() {
            if i == 0 {
                next.push(Line { target: parent.clone(), lane, from_row: row, from_lane: lane, key: key.clone() });
                continue;
            }
            let via = match next.iter().find(|l| &l.target == parent) {
                Some(sharing) => sharing.lane,
                None => lowest_free(&taken, false),
            };
            taken.insert(via);
            width = width.max(via + 1);
            next.push(Line { target: parent.clone(), lane: via, from_row: row, from_lane: lane, key: commit.merge_key.clone().or_else(|| key.clone()) });
        }
        open = next;
    }

    // Lines whose parent is below the window run off the bottom in their lane.
    for l in &open {
        if !index.contains_key(l.target.as_str()) {
            edges.push(Edge { from: l.from_row, from_lane: l.from_lane, lane: l.lane, to: commits.len(), to_lane: l.lane, key: l.key.clone() });
        }
    }
    Layout { rows, edges, lanes: width }
}
