//! Owner-only catalog and managed installs. A listing is data, never a command or download URL.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    net::IpAddr,
    path::Path,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use crate::{
    command::CommandResultStatus,
    db::Database,
    managed_skills::PUBLISHED_SKILLS,
    mcp::{
        CreateMcpServerParams, McpConfigIssue, McpConfigStore, McpExecutionLocation,
        McpMutationResult, McpPlacement, McpServerDefinition, McpServerSource, single_public_json,
    },
    member_capability::put_capability_item,
    platform::private_storage::{
        atomic_write_private_bytes, atomic_write_private_json, open_private_read_file,
        prepare_private_directory,
    },
    skill::{CommitSkillImportCommand, SkillLibraryService, validate_skill_name},
};

const LIMIT: usize = 256 * 1024;
const BUDGET: Duration = Duration::from_secs(5);
const CACHE: &str = "marketplace-cache.json";

struct Skill {
    slug: &'static str,
    name: &'static str,
    summary: &'static str,
    body: &'static str,
}

impl Skill {
    fn markdown(&self) -> String {
        format!(
            "---\nname: {}\ndescription: {}\n---\n\n# {}\n\n{}\n",
            self.slug, self.summary, self.name, self.body
        )
    }
}

const SKILLS: [Skill; 4] = [
    Skill {
        slug: "code-review",
        name: "Code Review · 代码评审",
        summary: "沿着调用链找出会影响用户的回归，给出可复现的证据。",
        body: "先确认比较基线、变更范围和预期行为。只读检查差异，沿入口追到数据写入、返回值和失败处理，核对调用方与已有测试。\n\n优先核实数据丢失、权限、兼容和并发问题。每个发现写出文件与行号、触发条件、实际后果和最小修法。区分已复现与静态推断，不把个人风格列为缺陷。\n\n按影响排序，末尾注明未覆盖的路径。没有确证的问题就直说。不要改代码或代为提交。",
    },
    Skill {
        slug: "pr-checklist",
        name: "PR Checklist · 合入清单",
        summary: "把这次改动真正需要的验收项、阻塞项和回退步骤列清楚。",
        body: "阅读变更说明、差异和已有检查结果。用一句话说明谁会感受到什么变化，再按实际影响挑选检查项：接口兼容、历史数据、权限边界、失败恢复、窄屏与多语言。\n\n每项标注通过、待验证或阻塞，并附对应证据或最短验证步骤。不要把未运行的检查标为通过。\n\n最后列出合入顺序、发布后观察指标和回退条件。只整理清单，不执行合并、发布或回滚。",
    },
    Skill {
        slug: "weekly-report",
        name: "周报整理",
        summary: "把零散记录整理成成果、进度、风险和下周计划。",
        body: "先确认汇报周期与读者。只用给定的任务、记录和数据，合并同一事项的多条进展，以最新状态为准。\n\n开头用两句话概括成果与风险。按目标列已交付变化、使用者收益和证据，区分已上线、已完成待验收、进行中。没有数据就不写数字。\n\n列出卡点、需要谁决定什么、最晚何时决定。下周计划写明预期结果和验收标准。隐去密钥及无关个人信息，不代为发送。",
    },
    Skill {
        slug: "bug-triage",
        name: "Bug 排障",
        summary: "从现象和日志缩小范围，找到第一个偏离预期的环节。",
        body: "记录版本、环境、输入、期望与实际结果，先消除时间线和请求标识的歧义。从最后一次正常样本和失败样本中找出最小差异。\n\n按调用顺序检查每个边界，只保留有证据的假设。给每个假设配一个可区分结果的最小只读检查。不要输出敏感值，不改线上配置。\n\n结论写清触发条件、第一处异常、影响范围和最小修复；附一条回归用例。证据不足时明确缺少哪一条记录。",
    },
];

struct Template {
    slug: &'static str,
    name: &'static str,
    summary: &'static str,
    source: &'static str,
    endpoint: &'static str,
    args: &'static [&'static str],
    headers: &'static [&'static str],
    disclosure: &'static str,
}

const TEMPLATES: [Template; 6] = [
    Template {
        slug: "github",
        name: "GitHub",
        summary: "查找仓库代码，浏览问题与拉取请求。",
        source: "https://github.com/github/github-mcp-server",
        endpoint: "https://api.githubcopilot.com/mcp/",
        args: &[],
        headers: &["Authorization"],
        disclosure: "启用后会向 GitHub 发送请求，访问范围由令牌决定。建议先用只读令牌。",
    },
    Template {
        slug: "notion",
        name: "Notion",
        summary: "查找文档、阅读页面和整理工作区内容。",
        source: "https://developers.notion.com/docs/mcp",
        endpoint: "https://mcp.notion.com/mcp",
        args: &[],
        headers: &["Authorization"],
        disclosure: "启用后会访问获得授权的 Notion 页面。需要有效的访问令牌，安装本身不会完成登录。",
    },
    Template {
        slug: "fetch",
        name: "Fetch · 网页读取",
        summary: "提取网页正文，方便摘要和资料比对。",
        source: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
        endpoint: "uvx",
        args: &["mcp-server-fetch"],
        headers: &[],
        disclosure: "启用后会用 uvx 下载并运行程序，能请求运行环境可访问的网址，包括内网地址。",
    },
    Template {
        slug: "playwright",
        name: "Playwright · 浏览器",
        summary: "在浏览器里核对页面、表单与交互。",
        source: "https://github.com/microsoft/playwright-mcp",
        endpoint: "npx",
        args: &["-y", "@playwright/mcp", "--isolated"],
        headers: &[],
        disclosure: "启用后会用 npx 下载并运行程序，能浏览网页、填写表单并提交操作。使用独立浏览器会话。",
    },
    Template {
        slug: "filesystem",
        name: "Filesystem · 文件管理",
        summary: "在你指定的目录内查找、阅读和编辑文件。",
        source: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
        endpoint: "npx",
        args: &["-y", "@modelcontextprotocol/server-filesystem"],
        headers: &[],
        disclosure: "启用后会用 npx 下载并运行程序，可读写指定目录内的文件。请选择单个工作目录。",
    },
    Template {
        slug: "sequential-thinking",
        name: "Sequential Thinking · 分步推演",
        summary: "将复杂问题拆成步骤，逐项修订和核对。",
        source: "https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking",
        endpoint: "npx",
        args: &["-y", "@modelcontextprotocol/server-sequential-thinking"],
        headers: &[],
        disclosure: "启用后会用 npx 下载并运行程序。传入的推演内容会交给该进程处理。",
    },
];

impl Template {
    fn http(&self) -> bool {
        self.endpoint.starts_with("https://")
    }

    fn card(&self, installed: bool) -> Value {
        json!({
            "id":format!("mcp:{}", self.slug), "kind":"mcp", "name":self.name, "slug":self.slug,
            "summary":self.summary, "sourceLabel":"LOOM 精选", "sourceUrl":self.source,
            "riskLevel":if self.http() { "medium" } else { "high" },
            "defaultLocation":if self.http() { "host" } else { "node" },
            "transport":if self.http() { "http" } else { "stdio" },
            "defaultEndpoint":self.endpoint, "defaultArgs":self.args,
            "requiredEnvKeys":[], "requiredHeaderKeys":self.headers, "installed":installed,
            "disclosure":{
                "writesMarkdownOnly":false, "runsLocalCommand":!self.http(),
                "accessesRemoteNetwork":true, "requiresCredentials":!self.headers.is_empty(),
                "touchesExternalCliConfig":false, "summary":self.disclosure,
            },
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pair {
    key: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInstall {
    item_id: String,
    expected_config_digest: String,
    name: Option<String>,
    execution_location: McpExecutionLocation,
    endpoint: Option<String>,
    args: Option<Vec<String>>,
    #[serde(default)]
    env: Vec<Pair>,
    #[serde(default)]
    headers: Vec<Pair>,
}

impl McpInstall {
    fn definition(&self, t: &Template) -> Result<McpServerDefinition> {
        let endpoint = self.endpoint.as_deref().unwrap_or(t.endpoint);
        ensure!(self.env.is_empty(), "此模板不需要环境变量。");
        if t.http() {
            ensure!(
                self.args.as_ref().is_none_or(Vec::is_empty),
                "网址连接不需要命令参数。"
            );
            let url = Url::parse(endpoint).context("请填写完整的 HTTPS 地址。")?;
            ensure!(
                url.scheme() == "https"
                    && url.host_str().is_some()
                    && url.username().is_empty()
                    && url.password().is_none(),
                "请使用不带账号密码的 HTTPS 地址。"
            );
            let mut headers = BTreeMap::new();
            for pair in &self.headers {
                let key = t
                    .headers
                    .iter()
                    .find(|key| key.eq_ignore_ascii_case(&pair.key))
                    .context("此模板不需要该请求头。")?;
                ensure!(
                    !pair.value.trim().is_empty()
                        && !pair.value.contains(['\r', '\n'])
                        && headers
                            .insert((*key).to_string(), pair.value.clone())
                            .is_none(),
                    "请核对请求头，不能留空或重复填写。"
                );
            }
            ensure!(
                headers.len() == t.headers.len(),
                "请填写模板要求的授权信息。"
            );
            return Ok(McpServerDefinition::StreamableHttp {
                url: endpoint.to_owned(),
                headers,
            });
        }
        ensure!(
            endpoint == t.endpoint && self.headers.is_empty(),
            "请保留模板中的启动命令。"
        );
        let fixed: Vec<String> = t.args.iter().map(|arg| (*arg).to_owned()).collect();
        let args = self.args.clone().unwrap_or_else(|| fixed.clone());
        if t.slug == "filesystem" {
            let dir = args.last().context("请选择工作目录。")?;
            let bytes = dir.as_bytes();
            let absolute = dir.starts_with('/')
                || (bytes.len() >= 3
                    && bytes[0].is_ascii_alphabetic()
                    && bytes[1] == b':'
                    && matches!(bytes[2], b'/' | b'\\'));
            ensure!(
                args.len() == fixed.len() + 1
                    && args.starts_with(&fixed)
                    && absolute
                    && !dir.contains('\0'),
                "请在固定参数后填写一个工作目录的绝对路径。"
            );
        } else {
            ensure!(args == fixed, "请保留模板中的启动参数。");
        }
        Ok(McpServerDefinition::Stdio {
            command: t.endpoint.to_owned(),
            args,
            cwd: None,
            env: BTreeMap::new(),
        })
    }

    pub(crate) fn install(
        self,
        store: &McpConfigStore,
        agents: &BTreeSet<String>,
    ) -> Result<McpMutationResult> {
        let template = TEMPLATES
            .iter()
            .find(|t| self.item_id.strip_prefix("mcp:") == Some(t.slug));
        let prepared = template.context("找不到这个 MCP 模板。").and_then(|t| {
            let definition = self.definition(t)?;
            single_public_json(self.name.as_deref().unwrap_or(t.slug), &definition, false)
        });
        let definition_json = match prepared {
            Ok(value) => value,
            Err(e) => {
                return Ok(McpMutationResult::Invalid {
                    issues: vec![McpConfigIssue::new(
                        "mcp.invalid_marketplace_template",
                        e.to_string(),
                        None,
                    )],
                });
            }
        };
        store.create_placed(
            CreateMcpServerParams {
                expected_config_digest: self.expected_config_digest,
                definition_json,
            },
            agents,
            McpPlacement {
                location: Some(self.execution_location),
                catalog_id: Some(Some(self.item_id)),
            },
            McpServerSource::Marketplace,
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CatalogQuery {
    #[serde(default)]
    query: String,
    #[serde(default)]
    kind: Kind,
    #[serde(default)]
    force_refresh: bool,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    #[default]
    All,
    Skill,
    Mcp,
}

// Only validated directory coordinates reach the cache; never retain upstream commands or URLs.
#[derive(Serialize, Deserialize, Clone)]
struct Listing {
    source: String,
    #[serde(alias = "skillId")]
    slug: String,
    name: String,
    installs: u64,
}

impl Listing {
    fn valid(&self) -> bool {
        let Some((owner, repo)) = self.source.split_once('/') else {
            return false;
        };
        safe_segment(owner)
            && safe_segment(repo)
            && available_slug(&self.slug)
            && !self.name.trim().is_empty()
            && self.name.len() <= 200
            && !self.name.chars().any(char::is_control)
            && !SKILLS.iter().any(|s| s.slug == self.slug)
    }

    fn id(&self) -> String {
        format!("skills.sh:{}/{}", self.source, self.slug)
    }

    fn url(&self) -> String {
        format!("https://skills.sh/{}/{}", self.source, self.slug)
    }
}

fn safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && !matches!(s, "." | "..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn available_slug(slug: &str) -> bool {
    validate_skill_name(slug).is_ok() && !PUBLISHED_SKILLS.contains(&slug)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    query: String,
    fetched_at: DateTime<Utc>,
    entries: Vec<Listing>,
}

fn cache(data_dir: &Path) -> Vec<Page> {
    let Ok(file) = open_private_read_file(&data_dir.join(CACHE)) else {
        return Vec::new();
    };
    let mut pages =
        serde_json::from_reader::<_, Vec<Page>>(file.take((LIMIT * 4) as u64)).unwrap_or_default();
    pages.retain(|p| {
        !p.entries.is_empty() && p.entries.len() <= 50 && p.entries.iter().all(Listing::valid)
    });
    pages
}

pub(crate) struct Catalog {
    source: &'static str,
    reason: Option<&'static str>,
    page: Option<Page>,
    params: CatalogQuery,
}

impl Catalog {
    fn resolve(data_dir: &Path, params: CatalogQuery, online: Result<Vec<Listing>>) -> Self {
        // Searches may finish concurrently. Serialize only the local read/modify/write, not HTTP.
        static CACHE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut pages = cache(data_dir);
        let (source, reason, page) = match online {
            Ok(entries) => {
                let page = Page {
                    query: params.query.clone(),
                    fetched_at: Utc::now(),
                    entries,
                };
                if !page.entries.is_empty() {
                    pages.retain(|p| p.query != page.query);
                    // Keep the leaderboard alongside recent searches, not just the last keystroke.
                    pages.sort_by_key(|p| !p.query.is_empty());
                    pages.truncate(4);
                    let saved: Vec<_> = std::iter::once(&page).chain(pages.iter()).collect();
                    let _ = atomic_write_private_json(&data_dir.join(CACHE), &saved);
                }
                ("online", None, Some(page))
            }
            Err(_) => {
                let selected = pages
                    .iter()
                    .position(|p| p.query == params.query)
                    .or_else(|| pages.iter().position(|p| p.query.is_empty()))
                    .or_else(|| (!pages.is_empty()).then_some(0));
                match selected {
                    Some(i) => (
                        "cache",
                        Some("暂时连不上在线市场，正在显示上次保存的列表。"),
                        Some(pages.swap_remove(i)),
                    ),
                    None => (
                        "curated",
                        Some("在线市场暂不可用，仍可安装内置精选。"),
                        None,
                    ),
                }
            }
        };
        Self {
            source,
            reason,
            page,
            params,
        }
    }

    pub(crate) async fn load(data_dir: &Path, mut params: CatalogQuery) -> Result<Self> {
        params.query = params.query.trim().to_owned();
        ensure!(
            params.query.chars().count() <= 100,
            "搜索内容请控制在 100 个字以内。"
        );
        let online = tokio::time::timeout(BUDGET, fetch_list(&params))
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("timeout")));
        Ok(Self::resolve(data_dir, params, online))
    }

    pub(crate) fn present(
        self,
        db: &Database,
        store: &McpConfigStore,
        agents: &BTreeSet<String>,
    ) -> Result<Value> {
        let mut installed = BTreeSet::new();
        let mut query = db.connection().prepare(
            "SELECT json_extract(r.source_metadata_json, '$.marketplace.itemId')
             FROM skill s JOIN skill_revision r ON s.current_revision_id=r.id
             JOIN member_skill_source m ON s.id=m.skill_id WHERE s.lifecycle_status='active'",
        )?;
        for item in query.query_map([], |row| row.get::<_, Option<String>>(0))? {
            if let Some(id) = item? {
                installed.insert(id);
            }
        }
        for server in store.get_with_raw_readonly(agents)?.0.servers {
            if server.source == McpServerSource::Marketplace
                && let Some(id) = server.catalog_id
            {
                installed.insert(id);
            }
        }
        Ok(self.cards(&installed))
    }

    fn cards(&self, installed: &BTreeSet<String>) -> Value {
        let mut items = Vec::new();
        let query = self.params.query.to_lowercase();
        let matches_query = |fields: &[&str]| {
            fields
                .iter()
                .any(|field| field.to_lowercase().contains(&query))
        };
        if self.params.kind != Kind::Mcp {
            for s in &SKILLS {
                if !matches_query(&[s.slug, s.name, s.summary]) {
                    continue;
                }
                let id = format!("skill:{}", s.slug);
                items.push(json!({
                    "id":id,"kind":"skill","name":s.name,"slug":s.slug,"summary":s.summary,
                    "sourceLabel":"LOOM 精选","riskLevel":"low","defaultLocation":"host",
                    "markdownPreview":s.markdown(),"installed":installed.contains(&id),
                    "disclosure":{
                        "writesMarkdownOnly":true,"runsLocalCommand":false,"accessesRemoteNetwork":false,
                        "requiresCredentials":false,"touchesExternalCliConfig":false,
                        "summary":"只把这份说明保存到 LOOM 技能库。不会运行程序，也不会自动分配给助手。"
                    }
                }));
            }
        }
        if self.params.kind != Kind::Skill {
            for t in &TEMPLATES {
                if matches_query(&[t.slug, t.name, t.summary]) {
                    items.push(t.card(installed.contains(&format!("mcp:{}", t.slug))));
                }
            }
        }
        if let Some(page) = &self.page
            && self.params.kind != Kind::Mcp
        {
            for entry in &page.entries {
                if page.query != self.params.query
                    && !matches_query(&[&entry.name, &entry.slug, &entry.source])
                {
                    continue;
                }
                items.push(json!({
                    "id":entry.id(),"kind":"skill","name":entry.name,"slug":entry.slug,
                    "summary":"来自社区的技能说明，分配给助手前请先阅读正文。",
                    "sourceLabel":format!("skills.sh · {}",entry.source),"sourceUrl":entry.url(),
                    "installCount":entry.installs,"riskLevel":"medium","defaultLocation":"host",
                    "installed":installed.contains(&entry.id()),
                    "disclosure":{
                        "writesMarkdownOnly":true,"runsLocalCommand":false,"accessesRemoteNetwork":true,
                        "requiresCredentials":false,"touchesExternalCliConfig":false,
                        "summary":"安装时只从对应仓库的固定提交读取 SKILL.md，不下载配套脚本。说明可能影响助手的操作，请先审阅。"
                    }
                }));
            }
        }
        json!({"source":self.source,"fetchedAt":self.page.as_ref().map(|p| p.fetched_at),
            "fallbackReason":self.reason,"items":items})
    }
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_documentation()
                && a != 0
                && a < 224
                && !matches!(
                    (a, b, c),
                    (100, 64..=127, _) | (192, 0, 0) | (192, 88, 99) | (198, 18..=19, _)
                )
                && v.octets() != [168, 63, 129, 16]
        }
        IpAddr::V6(v) => {
            let [a, b, ..] = v.segments();
            // Only global unicast, excluding protocol, transition and documentation ranges.
            (0x2000..=0x3fff).contains(&a)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                )
        }
    }
}

fn allowed_host(url: &Url) -> Result<&str> {
    let host = url.host_str().context("missing host")?;
    ensure!(
        url.scheme() == "https"
            && url.port_or_known_default() == Some(443)
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && matches!(
                host,
                "skills.sh" | "api.github.com" | "raw.githubusercontent.com"
            ),
        "invalid catalog URL"
    );
    Ok(host)
}

async fn get(url: Url, refresh: bool) -> Result<String> {
    let host = allowed_host(&url)?;
    let addresses: Vec<_> = tokio::net::lookup_host((host, 443)).await?.collect();
    ensure!(
        !addresses.is_empty() && addresses.iter().all(|a| public_ip(a.ip())),
        "non-public address"
    );
    // Pin the checked addresses for this request; neither redirects nor ambient proxies may
    // replace the target after validation. The caller budgets DNS and all requests together.
    let client = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(BUDGET)
        .user_agent("LOOM-marketplace")
        .resolve_to_addrs(host, &addresses)
        .build()?;
    let revision = host == "api.github.com" && url.path().ends_with("/commits/HEAD");
    let skill = host == "raw.githubusercontent.com";
    let mut request = client.get(url);
    if revision {
        // Request only the object ID, not a potentially huge or sensitive commit diff.
        request = request.header("Accept", "application/vnd.github.sha");
    }
    if refresh {
        request = request.header("Cache-Control", "no-cache");
    }
    let mut response = request.send().await?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        "catalog unavailable"
    );
    if skill {
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .unwrap_or_default()
            .trim();
        ensure!(
            matches!(mime, "text/plain" | "text/markdown"),
            "expected plain Markdown"
        );
    }
    ensure!(
        response.content_length().is_none_or(|n| n <= LIMIT as u64),
        "response too large"
    );
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(chunk.len() <= LIMIT - body.len(), "response too large");
        body.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8(body)?)
}

async fn fetch_list(params: &CatalogQuery) -> Result<Vec<Listing>> {
    // skills.sh leaderboard and the public search used by the Skills CLI. Never import a host
    // token. An authorization failure is a normal reason to use the local fallback.
    let url = if params.query.is_empty() {
        Url::parse("https://skills.sh/api/v1/skills?view=all-time&page=0&per_page=50")?
    } else {
        let mut url = Url::parse("https://skills.sh/api/search")?;
        url.query_pairs_mut()
            .append_pair("q", &params.query)
            .append_pair("limit", "50");
        url
    };
    let body = get(url, params.force_refresh).await?;
    let document: Value = serde_json::from_str(&body)?;
    let rows = document
        .get("data")
        .or_else(|| document.get("skills"))
        .and_then(Value::as_array)
        .context("invalid directory response")?;
    let mut seen = BTreeSet::new();
    let entries: Vec<_> = rows
        .iter()
        .filter_map(|row| serde_json::from_value::<Listing>(row.clone()).ok())
        .filter(|row| row.valid() && seen.insert(row.id()))
        .take(50)
        .collect();
    ensure!(
        !entries.is_empty() || (!params.query.is_empty() && rows.is_empty()),
        "invalid listings"
    );
    Ok(entries)
}

fn markdown(slug: &str, raw: &str) -> Result<String> {
    ensure!(
        available_slug(slug) && raw.len() <= LIMIT && !raw.contains('\0'),
        "invalid Markdown"
    );
    let raw = raw.replace("\r\n", "\n");
    let (front, body) = raw
        .strip_prefix("---\n")
        .and_then(|s| s.split_once("\n---\n"))
        .context("missing skill front matter")?;
    let metadata: serde_yaml::Value = serde_yaml::from_str(front)?;
    ensure!(
        metadata["name"].as_str() == Some(slug) && !body.trim().is_empty(),
        "skill name mismatch"
    );
    let description = metadata["description"]
        .as_str()
        .context("missing description")?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let lower = raw.to_ascii_lowercase();
    ensure!(
        !description.is_empty()
            && ![
                "<script",
                "<html",
                "<!doctype",
                "javascript:",
                "postinstall",
                "#!/"
            ]
            .iter()
            .any(|needle| lower.contains(*needle)),
        "unsupported executable content"
    );
    ensure!(
        metadata
            .as_mapping()
            .is_some_and(|m| m.keys().all(|k| k.as_str().is_some_and(|k| !matches!(
                k.to_ascii_lowercase().as_str(),
                "hooks" | "hook" | "scripts" | "command" | "commands" | "install"
            )))),
        "unsupported skill directives"
    );
    // Only these two inert fields survive. Tool grants, hooks and auxiliary files are never imported.
    let text = format!(
        "---\nname: {slug}\ndescription: {}\n---\n\n{}",
        serde_json::to_string(&description)?,
        body.trim()
    );
    ensure!(text.len() <= LIMIT, "skill too large");
    Ok(text)
}

async fn download(entry: &Listing) -> Result<(String, Value)> {
    ensure!(entry.valid(), "invalid directory entry");
    let base = format!("https://api.github.com/repos/{}", entry.source);
    let head = get(Url::parse(&format!("{base}/commits/HEAD"))?, false).await?;
    let sha = head.trim();
    ensure!(
        sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid revision"
    );
    let tree: Value = serde_json::from_str(
        &get(
            Url::parse(&format!("{base}/git/trees/{sha}?recursive=1"))?,
            false,
        )
        .await?,
    )?;
    ensure!(tree["truncated"] == false, "incomplete repository tree");
    let mut paths = tree["tree"]
        .as_array()
        .context("missing repository tree")?
        .iter()
        .filter_map(|file| {
            let path = file["path"].as_str()?;
            (file["type"] == "blob"
                && file["mode"] == "100644"
                && file["size"].as_u64()? <= LIMIT as u64
                && path.split('/').all(safe_segment)
                && path.rsplit('/').next() == Some("SKILL.md"))
            .then_some(path)
        })
        .collect::<Vec<_>>();
    // The front-matter name, not the folder, is authoritative. Prefer exact folders before
    // looking at a bounded number of sibling candidates (some repos shorten folder names).
    paths.sort_by_key(|p| p.rsplit('/').nth(1) != Some(entry.slug.as_str()));
    for path in paths.into_iter().take(6) {
        let url = Url::parse(&format!(
            "https://raw.githubusercontent.com/{}/{sha}/{path}",
            entry.source
        ))?;
        let body = get(url, false).await?;
        if let Ok(text) = markdown(&entry.slug, &body) {
            return Ok((
                text,
                json!({"itemId":entry.id(),"sourceUrl":entry.url(),"commit":sha,"path":path}),
            ));
        }
    }
    anyhow::bail!("no matching SKILL.md")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SkillInstall {
    item_id: String,
    source_url: Option<String>,
}

pub(crate) struct PreparedSkill {
    slug: String,
    text: String,
    origin: Value,
}

fn rejected(slug: &str, message: &str) -> Value {
    json!({"status":"rejected","slug":slug,"message":message})
}

impl SkillInstall {
    pub(crate) async fn prepare(
        self,
        data_dir: &Path,
    ) -> std::result::Result<PreparedSkill, Value> {
        if let Some(s) = SKILLS
            .iter()
            .find(|s| self.item_id.strip_prefix("skill:") == Some(s.slug))
        {
            if self.source_url.is_some() {
                return Err(rejected(s.slug, "内置技能不需要外部链接。"));
            }
            return Ok(PreparedSkill {
                slug: s.slug.into(),
                text: s.markdown(),
                origin: json!({"itemId":self.item_id}),
            });
        }
        let Some(listing) = cache(data_dir)
            .into_iter()
            .flat_map(|p| p.entries)
            .find(|entry| entry.id() == self.item_id)
        else {
            return Err(rejected("", "列表中没有这个技能，请刷新后重试。"));
        };
        if self.source_url.is_some_and(|url| url != listing.url()) {
            return Err(rejected(&listing.slug, "链接与市场记录不一致，未安装。"));
        }
        match tokio::time::timeout(BUDGET, download(&listing)).await {
            Ok(Ok((text, origin))) => Ok(PreparedSkill {
                slug: listing.slug,
                text,
                origin,
            }),
            _ => Err(rejected(
                &listing.slug,
                "未能取得符合要求的 SKILL.md，请检查来源或稍后再试。",
            )),
        }
    }
}

impl PreparedSkill {
    pub(crate) fn install(
        self,
        db: &mut Database,
        library: &SkillLibraryService,
        store: &McpConfigStore,
    ) -> Result<Value> {
        let slug = &self.slug;
        if !available_slug(slug) {
            return Ok(rejected(slug, "这个名字由内置技能保留。"));
        }
        let existing = library
            .list(db)?
            .into_iter()
            .find(|skill| skill.name == *slug);
        let (skill_id, status, message) = if let Some(skill) = existing {
            if skill.current_revision.source_metadata["marketplace"]["itemId"]
                != self.origin["itemId"]
                || skill.lifecycle_status != "active"
            {
                return Ok(rejected(slug, "已存在同名技能，未覆盖原内容。"));
            }
            (skill.id, "already_installed", "技能库里已有这项技能。")
        } else {
            let source = library
                .root()
                .join(".staging")
                .join(Uuid::new_v4().to_string());
            let dir = source.join(slug);
            prepare_private_directory(&dir)?;
            let inspected = atomic_write_private_bytes(&dir.join("SKILL.md"), self.text.as_bytes())
                .and_then(|_| library.inspect_import(db, &dir));
            let _ = fs::remove_dir_all(&source);
            let inspection = inspected?;
            let [candidate] = inspection.candidates.as_slice() else {
                return Ok(rejected(slug, "技能正文未通过检查。"));
            };
            if candidate.name != *slug
                || candidate.file_count != 1
                || candidate.total_bytes > LIMIT as u64
                || candidate.existing_skill_id.is_some()
            {
                return Ok(rejected(slug, "只接受单个 SKILL.md，不会覆盖已有内容。"));
            }
            let envelope = crate::application::user_command_envelope(
                Uuid::new_v4().to_string(),
                CommitSkillImportCommand {
                    staging_token: inspection.staging_token,
                    candidate_name: slug.clone(),
                    expected_digest: candidate.content_digest.clone(),
                    expected_skill_version: None,
                    confirm_update: false,
                },
            );
            let result = library
                .commit_import_from(db, &envelope, Some(&self.origin))?
                .result;
            if result.status != CommandResultStatus::Applied {
                return Ok(rejected(slug, "未能保存技能，未覆盖原内容。"));
            }
            (
                result.payload["skillId"]
                    .as_str()
                    .context("missing skill id")?
                    .to_owned(),
                "installed",
                "已加入技能库，尚未分配给助手。",
            )
        };
        // Also repairs an interrupted install without resetting existing tool-name claims.
        let registered: bool = db.connection().query_row(
            "SELECT EXISTS(SELECT 1 FROM member_skill_source WHERE skill_id=?1)",
            [&skill_id],
            |r| r.get(0),
        )?;
        if !registered {
            let params = serde_json::from_value(
                json!({"kind":"skill","itemId":format!("library:{skill_id}")}),
            )?;
            put_capability_item(db, store, library, &params)?;
        }
        Ok(json!({"status":status,"slug":slug,"skillId":skill_id,"message":message}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("loom-market-{}", Uuid::new_v4()));
        prepare_private_directory(&path).unwrap();
        path
    }

    #[test]
    fn catalog_falls_back_without_losing_curated_cards_or_cache_age() {
        let root = root();
        let list = |online| {
            Catalog::resolve(&root, serde_json::from_value(json!({})).unwrap(), online)
                .cards(&BTreeSet::new())
        };
        let offline = list(Err(anyhow::anyhow!("offline")));
        assert_eq!(offline["source"], "curated");
        assert!(offline["fetchedAt"].is_null());
        let cards = offline["items"].as_array().unwrap();
        assert_eq!(cards.len(), 10);
        assert!(
            cards
                .iter()
                .all(|i| i["disclosure"]["touchesExternalCliConfig"] == false)
        );
        let online = list(Ok(vec![Listing {
            source: "org/repo".into(),
            slug: "demo".into(),
            name: "Demo".into(),
            installs: 5,
        }]));
        assert_eq!(online["source"], "online");
        let cached = list(Err(anyhow::anyhow!("offline")));
        assert_eq!(cached["source"], "cache");
        assert!(cached["fetchedAt"].is_string());
        assert_eq!(cached["fetchedAt"], online["fetchedAt"]);
        assert_eq!(cached["items"], online["items"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn downloader_rejects_untrusted_origins_and_non_public_dns_results() {
        for url in [
            "http://skills.sh",
            "https://skills.sh.evil.test",
            "https://a@skills.sh",
            "https://skills.sh:8443",
            "https://169.254.169.254/latest",
            "https://[::1]",
        ] {
            assert!(allowed_host(&Url::parse(url).unwrap()).is_err());
        }
        for ip in [
            "::1",
            "::ffff:127.0.0.1",
            "fd00::1",
            "fe80::1",
            "10.1.2.3",
            "192.168.1.1",
            "172.16.0.1",
            "100.100.100.200",
            "169.254.169.254",
            "168.63.129.16",
        ] {
            assert!(!public_ip(ip.parse().unwrap()), "{ip}");
        }
        for s in ["..", "%2f", "repo/path", r"..\bin"] {
            assert!(!safe_segment(s));
        }
        assert!(public_ip("1.1.1.1".parse().unwrap()));
    }

    #[test]
    fn accepts_only_markdown_without_install_actions_or_published_names() {
        let sample = "---\nname: demo\ndescription: Example\n---\nRead the diff.";
        assert!(markdown("demo", sample).is_ok());
        for bad in [
            "#!/bin/sh",
            "postinstall: hello",
            "<script>alert(1)</script>",
            "\0",
        ] {
            assert!(markdown("demo", &format!("{sample}\n{bad}")).is_err());
        }
        assert!(markdown("demo", &sample.replace("name:", "hooks: []\nname:")).is_err());
        assert!(markdown("demo", &format!("{sample}{}", "x".repeat(LIMIT))).is_err());
        for name in PUBLISHED_SKILLS {
            assert!(markdown(name, &sample.replace("demo", name)).is_err());
        }
    }

    #[tokio::test]
    async fn curated_skill_is_registered_once_without_any_assignment() {
        let root = root();
        let mut db = Database::open(&root.join("db")).unwrap();
        let library = SkillLibraryService::new(root.join("skills")).unwrap();
        let store = McpConfigStore::new(root.join("mcp.json"));
        for status in ["installed", "already_installed"] {
            let params = SkillInstall {
                item_id: "skill:code-review".into(),
                source_url: None,
            };
            let result = params
                .prepare(&root)
                .await
                .unwrap()
                .install(&mut db, &library, &store)
                .unwrap();
            assert_eq!(result["status"], status);
            let skill = library
                .get(&db, result["skillId"].as_str().unwrap())
                .unwrap()
                .unwrap();
            assert!(skill.group_assignments.is_empty() && skill.assigned_agent_ids.is_empty());
            assert_eq!(skill.current_revision.file_count, 1);
            let catalog = Catalog::resolve(
                &root,
                serde_json::from_value(json!({})).unwrap(),
                Err(anyhow::anyhow!("offline")),
            );
            assert_eq!(
                catalog.present(&db, &store, &BTreeSet::new()).unwrap()["items"][0]["installed"],
                true
            );
        }
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn marketplace_mcp_is_disabled_and_preserves_location_without_running_anything() {
        let root = root();
        let agents = BTreeSet::new();
        let store = McpConfigStore::new(root.join("mcp.json"));
        let input = json!({"itemId":"mcp:sequential-thinking","executionLocation":"node",
            "expectedConfigDigest":store.get(&agents).unwrap().config_digest});
        let install = |params| {
            serde_json::from_value::<McpInstall>(params)
                .unwrap()
                .install(&store, &agents)
                .unwrap()
        };
        let mut untrusted = input.clone();
        untrusted["args"] = json!(["other-package"]);
        assert!(matches!(
            install(untrusted),
            McpMutationResult::Invalid { .. }
        ));
        assert!(matches!(
            install(input.clone()),
            McpMutationResult::Ok { .. }
        ));
        assert!(matches!(install(input), McpMutationResult::Conflict { .. }));
        let server = store.get(&agents).unwrap().servers.remove(0);
        assert_eq!(
            server.catalog_id.as_deref(),
            Some("mcp:sequential-thinking")
        );
        assert_eq!(server.source, McpServerSource::Marketplace);
        assert_eq!(server.execution_location, Some(McpExecutionLocation::Node));
        assert!(!server.enabled && server.assigned_agent_ids.is_empty());
        let digest = store.get(&agents).unwrap().config_digest;
        let enabled = store
            .set_enabled(
                serde_json::from_value(json!({
                    "expectedConfigDigest":digest,"serverId":server.server_id,"enabled":true
                }))
                .unwrap(),
                &agents,
            )
            .unwrap();
        let McpMutationResult::Ok { config_digest, .. } = enabled else {
            panic!("enable")
        };
        let (params, placement) = McpPlacement::split(json!({
            "expectedConfigDigest":config_digest,"serverId":server.server_id,
            "executionLocation":"host","definitionJson":r#"{"mcpServers":{"demo":{"command":"example"}}}"#
        })).unwrap();
        let moved = store.update_placed(params, &agents, placement).unwrap();
        let McpMutationResult::Ok { config, .. } = moved else {
            panic!("move")
        };
        let updated = &config.servers[0];
        assert!(!updated.enabled && !updated.risk_acknowledged);
        assert_eq!(updated.risk_level, crate::mcp::McpRiskLevel::High);
        fs::remove_dir_all(root).unwrap();
    }
}
