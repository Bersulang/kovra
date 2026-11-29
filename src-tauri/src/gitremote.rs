//! The Git module: tags (list, delete, push, restore) and remote repositories (list, add, rename,
//! change the address, remove). Everything goes through `gitops::exec`; nothing here keeps a credential.

use crate::gitbranch::{known_remote, remotes_of, safe_ref, sync_of};
use crate::gitops::{exec, read, write_ok, Op, Opts, Progress, SyncResult};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const FS: char = '\u{1f}';

// ---------------------------------------------------------------------------------------------
// tags
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TagInfo {
    pub name: String,
    /// The commit the tag points to.
    pub sha: String,
    /// What `refs/tags/<name>` holds (the tag object of an annotated tag, else the commit): needed to bring a deleted tag back.
    pub object: String,
    pub annotated: bool,
    /// The message (first line) of an annotated tag, else the subject of the commit.
    pub subject: String,
    /// When the tag (or the commit, for a lightweight one) was made.
    pub time: i64,
}

/// All tags that point to a commit (a tag of a tree or a blob is left out), newest first.
pub fn tags(dir: &str) -> Result<Vec<TagInfo>, String> {
    let fmt = format!("--format=%(refname){FS}%(objectname){FS}%(objecttype){FS}%(*objectname){FS}%(*objecttype){FS}%(contents:subject){FS}%(*contents:subject){FS}%(creatordate:unix)");
    let out = read(dir, &["for-each-ref", &fmt, "--sort=-creatordate", "refs/tags"])?;
    let mut v = vec![];
    for line in out.lines() {
        let f: Vec<&str> = line.trim_end_matches('\r').split(FS).collect();
        if f.len() < 8 {
            continue;
        }
        let Some(name) = f[0].strip_prefix("refs/tags/") else { continue };
        let annotated = f[2] == "tag";
        let (sha, kind) = if annotated { (f[3], f[4]) } else { (f[1], f[2]) };
        if kind != "commit" {
            continue;
        }
        let subject = if annotated && !f[5].is_empty() { f[5] } else if annotated { f[6] } else { f[5] };
        v.push(TagInfo { name: name.to_string(), sha: sha.to_string(), object: f[1].to_string(), annotated, subject: subject.to_string(), time: f[7].trim().parse().unwrap_or(0) });
    }
    Ok(v)
}

fn tag_exists(dir: &str, name: &str) -> bool {
    read(dir, &["rev-parse", "--verify", "--quiet", &format!("refs/tags/{name}")]).is_ok()
}

/// A tag name that exists, as an argument (no option, no whitespace).
fn existing_tag(dir: &str, name: &str) -> Result<String, String> {
    let n = safe_ref(name).map_err(|_| trf!("不是有效的标签名：{name}", "Not a valid tag name: {name}"))?;
    if !tag_exists(dir, &n) {
        return Err(trf!("没有名为 {n} 的标签", "No tag named {n}"));
    }
    Ok(n)
}

#[derive(Debug, Clone, Serialize)]
pub struct TagRemote {
    pub remote: String,
    /// The remote has a tag of this name (`None`: it could not be asked).
    pub has: Option<bool>,
    /// The commit (or tag object) the remote's tag holds.
    pub sha: Option<String>,
    /// The remote's tag points somewhere else than the local one.
    pub differs: bool,
    pub error: Option<String>,
}

/// Which remotes have a tag of this name (`git ls-remote --tags`, asks the network; a remote that cannot be asked says why).
pub fn tag_remotes(dir: &str, name: &str, op: Option<Arc<Op>>) -> Result<Vec<TagRemote>, String> {
    let n = existing_tag(dir, name)?;
    let local = read(dir, &["rev-parse", "--verify", "--quiet", &format!("refs/tags/{n}")]).unwrap_or_default().trim().to_string();
    let mut out = vec![];
    for r in remotes_of(dir) {
        let refname = format!("refs/tags/{n}");
        let o = exec(dir, &["ls-remote", "--tags", "--refs", &r, &refname], &Opts { network: true, read: true, op: op.clone(), ..Default::default() })?;
        if o.cancelled {
            return Err(tr!("已取消", "Cancelled").into());
        }
        if !o.ok() {
            let t = o.text();
            let msg = if crate::gitops::is_auth_error(&t) { tr!("需要登录，请先在终端里执行一次 git fetch 完成认证", "Sign-in needed: run git fetch once in a terminal to authenticate").to_string() } else { t.lines().last().unwrap_or("").to_string() };
            out.push(TagRemote { remote: r, has: None, sha: None, differs: false, error: Some(msg) });
            continue;
        }
        let sha = o.out().lines().find_map(|l| l.split_once('\t').filter(|(_, rf)| *rf == refname).map(|(s, _)| s.trim().to_string()));
        let differs = sha.as_ref().is_some_and(|s| *s != local);
        out.push(TagRemote { remote: r, has: Some(sha.is_some()), sha, differs, error: None });
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize)]
pub struct TagDeleteOutcome {
    pub name: String,
    /// What the tag held (for 撤销).
    pub object: String,
    /// Remotes the tag was deleted from.
    pub deleted_remote: Vec<String>,
    /// Remotes where it failed: (remote, git's words).
    pub failed_remote: Vec<(String, String)>,
    pub cancelled: bool,
}

/// `git tag -d`, and for the remotes named `git push <remote> --delete refs/tags/<name>`. The local tag goes first; a remote that refuses
/// does not bring it back.
pub fn delete_tag(dir: &str, name: &str, remotes: &[String], op: Option<Arc<Op>>, progress: Option<Progress>) -> Result<TagDeleteOutcome, String> {
    let n = existing_tag(dir, name)?;
    let mut rs = vec![];
    for r in remotes {
        rs.push(known_remote(dir, r)?);
    }
    let object = read(dir, &["rev-parse", "--verify", &format!("refs/tags/{n}")])?.trim().to_string();
    write_ok(dir, &["tag", "-d", &n], None)?;
    let mut out = TagDeleteOutcome { name: n.clone(), object, deleted_remote: vec![], failed_remote: vec![], cancelled: false };
    for r in rs {
        let o = exec(dir, &["push", &r, "--delete", &format!("refs/tags/{n}")], &Opts { op: op.clone(), progress: progress.clone(), network: true, ..Default::default() })?;
        if o.cancelled {
            out.cancelled = true;
            break;
        }
        if o.ok() {
            out.deleted_remote.push(r);
        } else {
            let t = o.text();
            out.failed_remote.push((r, if crate::gitops::is_auth_error(&t) { tr!("需要登录，请先在终端里执行一次 git fetch 完成认证", "Sign-in needed: run git fetch once in a terminal to authenticate").into() } else { t }));
        }
    }
    Ok(out)
}

/// Bring a deleted tag back (it only works while no tag of that name exists and the object is still in the repository).
pub fn restore_tag(dir: &str, name: &str, object: &str) -> Result<(), String> {
    let n = safe_ref(name).map_err(|_| trf!("不是有效的标签名：{name}", "Not a valid tag name: {name}"))?;
    if tag_exists(dir, &n) {
        return Err(trf!("已经有名为 {n} 的标签", "A tag named {n} already exists"));
    }
    if !crate::gitlog::valid_hash(object.trim()) {
        return Err(tr!("不是有效的哈希", "Not a valid hash").into());
    }
    let full = read(dir, &["rev-parse", "--verify", "--quiet", &format!("{}^{{object}}", object.trim())]).map_err(|_| tr!("这个标签的内容已经找不到了", "The content of this tag can't be found anymore").to_string())?.trim().to_string();
    write_ok(dir, &["update-ref", &format!("refs/tags/{n}"), &full, ""], None)?;
    Ok(())
}

/// `git push <remote> refs/tags/<name>`: never forced; a remote that has another tag of that name says so.
pub fn push_tag(dir: &str, remote: &str, name: &str, op: Option<Arc<Op>>, progress: Option<Progress>) -> Result<SyncResult, String> {
    let n = existing_tag(dir, name)?;
    let r = known_remote(dir, remote)?;
    let spec = format!("refs/tags/{n}:refs/tags/{n}");
    let o = exec(dir, &["push", &r, &spec], &Opts { op, progress, network: true, ..Default::default() })?;
    Ok(sync_of(&o, &format!("git push {r} {n}")))
}

// ---------------------------------------------------------------------------------------------
// remotes
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RemoteInfo {
    pub name: String,
    pub url: String,
    /// The address pushes go to, when it is not the same.
    pub push_url: Option<String>,
    /// Remote branches of it that exist here (`refs/remotes/<name>/*`, not `HEAD`): removing the remote deletes these references.
    pub branches: u32,
    /// Local branches whose upstream is on this remote.
    pub tracking: Vec<String>,
    /// The address carries a user name and a password / token.
    pub credentials: bool,
}

/// An address with a password (`https://user:pass@host/…`) or a long token as the user name.
pub fn url_has_credentials(url: &str) -> bool {
    let Some((_scheme, rest)) = url.split_once("://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let Some((userinfo, _host)) = authority.rsplit_once('@') else { return false };
    userinfo.contains(':') || (userinfo.len() >= 20 && userinfo.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
}

fn config_values(dir: &str, key: &str) -> Vec<String> {
    read(dir, &["config", "--get-all", key]).unwrap_or_default().lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
}

pub fn remotes(dir: &str) -> Result<Vec<RemoteInfo>, String> {
    let names = remotes_of(dir);
    let refs = read(dir, &["for-each-ref", "--format=%(refname)", "refs/remotes"]).unwrap_or_default();
    let heads = read(dir, &["for-each-ref", &format!("--format=%(refname:short){FS}%(upstream:remotename)"), "refs/heads"]).unwrap_or_default();
    let mut v = vec![];
    for name in names {
        let url = config_values(dir, &format!("remote.{name}.url")).into_iter().next().unwrap_or_default();
        let push = config_values(dir, &format!("remote.{name}.pushurl")).into_iter().next().filter(|p| *p != url);
        let prefix = format!("refs/remotes/{name}/");
        let branches = refs.lines().filter(|l| l.starts_with(&prefix) && !l.ends_with("/HEAD")).count() as u32;
        let tracking = heads.lines().filter_map(|l| l.split_once(FS)).filter(|(_, r)| *r == name).map(|(b, _)| b.to_string()).collect();
        let credentials = url_has_credentials(&url) || push.as_deref().is_some_and(url_has_credentials);
        v.push(RemoteInfo { name, url, push_url: push, branches, tracking, credentials });
    }
    Ok(v)
}

/// Why `name` cannot be the name of a remote (`None`: it can).
pub fn check_remote_name(dir: &str, name: &str, ignore: Option<&str>) -> Option<String> {
    let n = name;
    if n.trim().is_empty() {
        return Some(tr!("请填写名称", "Enter a name").into());
    }
    if n != n.trim() || n.starts_with(['-', '.']) || n.ends_with('.') || n.contains("..") || n.chars().any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\/@{".contains(c)) {
        return Some(trf!("“{n}”不是合法的远程仓库名（不能有空格、斜杠和 ~ ^ : ? * [ \\ @ {{）", "“{n}” isn't a valid remote name (no spaces, slashes or ~ ^ : ? * [ \\ @ {{)"));
    }
    match exec(dir, &["check-ref-format", &format!("refs/remotes/{n}/x")], &Opts { read: true, ..Default::default() }) {
        Ok(o) if o.ok() => {}
        _ => return Some(trf!("“{n}”不是合法的远程仓库名", "“{n}” isn't a valid remote name")),
    }
    if Some(n) != ignore && remotes_of(dir).iter().any(|r| r == n) {
        return Some(trf!("已经有名为 {n} 的远程仓库", "A remote named {n} already exists"));
    }
    None
}

/// Why `url` cannot be the address of a remote (`None`: it can). The check is on what is dangerous as an argument or a transport, not on
/// whether the address exists.
pub fn check_remote_url(url: &str) -> Option<String> {
    let u = url;
    if u.trim().is_empty() {
        return Some(tr!("请填写地址", "Enter a URL").into());
    }
    if u != u.trim() || u.chars().any(|c| c.is_control()) {
        return Some(tr!("地址前后不能有空白，也不能有换行等控制字符", "The URL can't start or end with whitespace or contain control characters like line breaks").into());
    }
    if u.starts_with('-') {
        return Some(tr!("地址不能以 - 开头", "The URL can't start with -").into());
    }
    let lower = u.to_lowercase();
    if let Some((scheme, _)) = lower.split_once("::")
        && !scheme.is_empty()
        && scheme.chars().all(|c| c.is_ascii_alphanumeric())
    {
        return Some(trf!("不支持 {scheme}:: 这种远程助手地址（它可以执行命令）", "Remote helper URLs like {scheme}:: aren't supported (they can run commands)"));
    }
    None
}

#[derive(Debug, Clone, Serialize)]
pub struct RemoteCheck {
    pub name_error: Option<String>,
    pub url_error: Option<String>,
    /// The address has credentials in it.
    pub credentials: bool,
}

/// Live validation of the fields of the dialog (the part that is not given is not checked).
pub fn check_remote(dir: &str, name: Option<&str>, url: Option<&str>, ignore: Option<&str>) -> RemoteCheck {
    RemoteCheck { name_error: name.and_then(|n| check_remote_name(dir, n, ignore)), url_error: url.and_then(check_remote_url), credentials: url.is_some_and(url_has_credentials) }
}

#[derive(Debug, Clone, Serialize)]
pub struct RemoteOutcome {
    pub name: String,
    pub output: String,
    /// The address has credentials in it (the window warns).
    pub credentials: bool,
    /// Remote branches that went away (remove) or were renamed (rename).
    pub branches: u32,
}

fn branches_of(dir: &str, name: &str) -> u32 {
    remotes(dir).ok().and_then(|v| v.into_iter().find(|r| r.name == name)).map(|r| r.branches).unwrap_or(0)
}

/// `git remote add <name> <url>`.
pub fn add_remote(dir: &str, name: &str, url: &str) -> Result<RemoteOutcome, String> {
    if let Some(e) = check_remote_name(dir, name, None) {
        return Err(e);
    }
    if let Some(e) = check_remote_url(url) {
        return Err(e);
    }
    let out = write_ok(dir, &["remote", "add", "--", name, url], None)?;
    Ok(RemoteOutcome { name: name.to_string(), output: out, credentials: url_has_credentials(url), branches: 0 })
}

/// `git remote rename`: the remote-tracking branches and the upstream settings of local branches follow.
pub fn rename_remote(dir: &str, old: &str, new: &str) -> Result<RemoteOutcome, String> {
    let old = known_remote(dir, old)?;
    if let Some(e) = check_remote_name(dir, new, Some(&old)) {
        return Err(e);
    }
    if new == old {
        return Err(tr!("新名称和现在的一样", "The new name is the same as the current one").into());
    }
    let branches = branches_of(dir, &old);
    let out = write_ok(dir, &["remote", "rename", "--", &old, new], None)?;
    Ok(RemoteOutcome { name: new.to_string(), output: out, credentials: false, branches })
}

#[derive(Debug, Clone, Deserialize)]
pub struct SetUrlRequest {
    pub name: String,
    pub url: String,
    /// `None`: the address for pushes stays as it is; an empty text removes it; else it is set.
    #[serde(default)]
    pub push_url: Option<String>,
}

/// Change the address (and optionally the address for pushes) of a remote.
pub fn set_remote_url(dir: &str, req: &SetUrlRequest) -> Result<RemoteOutcome, String> {
    let name = known_remote(dir, &req.name)?;
    if let Some(e) = check_remote_url(&req.url) {
        return Err(e);
    }
    let mut cred = crate::gitremote::url_has_credentials(&req.url);
    write_ok(dir, &["remote", "set-url", "--", &name, &req.url], None)?;
    match req.push_url.as_deref() {
        None => {}
        Some("") => {
            // (no value to remove is not a failure)
            let _ = exec(dir, &["config", "--unset-all", &format!("remote.{name}.pushurl")], &Opts::default())?;
        }
        Some(p) => {
            if let Some(e) = check_remote_url(p) {
                return Err(e);
            }
            cred |= url_has_credentials(p);
            write_ok(dir, &["remote", "set-url", "--push", "--", &name, p], None)?;
        }
    }
    Ok(RemoteOutcome { name, output: String::new(), credentials: cred, branches: 0 })
}

/// `git remote remove`: its remote-tracking branches are deleted and local branches lose their upstream.
pub fn remove_remote(dir: &str, name: &str) -> Result<RemoteOutcome, String> {
    let n = known_remote(dir, name)?;
    let branches = branches_of(dir, &n);
    let out = write_ok(dir, &["remote", "remove", "--", &n], None)?;
    Ok(RemoteOutcome { name: n, output: out, credentials: false, branches })
}

#[cfg(test)]
mod tests;
