//! Boundary multi-user simulation for the Web Host.
//!
//! The Host runs one shared Core, so cloud users are separated only at this
//! network boundary: camp and agent ownership live in a private sidecar next
//! to the credential store, never in Core, and the sidecar deliberately holds
//! no tokens. When only the Owner identity exists (`enabled() == false`) every
//! gate and filter here is skipped and the Host behaves exactly as before.
//!
//! The identity count is read live from the credential registry on every
//! decision instead of being remembered from startup: creating a cloud user
//! turns the boundary on and deleting the last one returns the Host to personal
//! mode without a restart. Camps and agents created while the Host was personal
//! carry no row, and stay with the Owner — never with a member — after the first
//! member is added.

use anyhow::{Context, Result, ensure};
use loom_core::platform::{atomic_write_private_bytes, open_private_read_file};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap,HashSet},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use crate::{
    auth::{Sessions, valid_cloud_user_id},
    operations::Operation,
};

const STORE_FILE: &str = "cloud-multiuser.json";
const MAX_STORE_BYTES: usize = 1024 * 1024;
const MAX_RECORD_ID_BYTES: usize = 128;
/// Core's current notification projection schema, kept in sync by hand so the
/// empty multi-user projections stay shape-compatible without forwarding.
const NOTIFICATION_SCHEMA_VERSION: i64 = 11;
/// Core's push ledger bound (`application::push::LEDGER_CAPACITY`), kept in sync
/// by hand so the empty projection never advertises a different capacity.
const PUSH_LEDGER_CAPACITY: usize = 256;

/// The live cloud-identity source. The boundary asks on every decision, so a
/// created or deleted identity takes effect (and reverts to personal mode)
/// immediately; the count is never a snapshot taken at startup.
pub trait Identities: Send + Sync {
    /// How many cloud identities exist right now.
    fn cloud_identity_count(&self) -> usize;
    fn was_shared(&self) -> bool { false }
}

/// A fixed count is the personal Host (`1`) and the only shape tests need.
impl Identities for usize {
    fn cloud_identity_count(&self) -> usize {
        *self
    }
}

/// A count a test or embedder can move while the boundary is running.
impl Identities for AtomicUsize {
    fn cloud_identity_count(&self) -> usize {
        self.load(Ordering::Relaxed)
    }
}

/// The credential registry is the one authority on which identities exist.
impl Identities for Sessions {
    fn was_shared(&self) -> bool { self.has_reserved_cloud_users() }
    fn cloud_identity_count(&self) -> usize {
        self.cloud_users().len()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredMultiuser {
    version: u32,
    #[serde(default)]
    retired_camps: HashSet<String>,
    #[serde(default)]
    retired_agents: HashSet<String>,
    #[serde(default)]
    camps: HashMap<String, StoredCampOwnership>,
    #[serde(default)]
    agents: HashMap<String, StoredAgentOwnership>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredCampOwnership {
    owner_user_id: String,
    #[serde(default)]
    member_user_ids: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredAgentOwnership {
    owner_user_id: String,
}

#[derive(Default, Clone)]
struct MultiuserState {
    retired_camps: HashSet<String>,
    retired_agents: HashSet<String>,
    camps: HashMap<String, CampOwnership>,
    agents: HashMap<String, String>,
}

#[derive(Clone)]
struct CampOwnership {
    owner_user_id: String,
    member_user_ids: Vec<String>,
}

pub struct Multiuser {
    pub(crate) identity_transition: tokio::sync::RwLock<()>,
    path: Option<PathBuf>,
    /// Live identity source; never the count this store opened with.
    identities: Arc<dyn Identities>,
    state: Mutex<MultiuserState>,
}

/// One admission decision for `/api/v1/request` in multi-user mode.
pub enum Gate {
    Allow,
    /// Unified small denial: an unknown scope and a forbidden one are
    /// indistinguishable, and the request is never forwarded to Core.
    Deny,
    /// Serve a synthetic projection without forwarding to Core.
    Respond(Value),
}

pub enum AddMember {
    NotFound,
    Denied,
    Added { member_user_ids: Vec<String> },
}

pub enum RemoveMember {
    NotFound,
    Denied,
    Removed { member_user_ids: Vec<String> },
}

impl Multiuser {
    /// Opens the sidecar ownership store. A missing file is an empty store; a
    /// damaged file fails closed so the boundary never guesses ownership.
    pub fn open(data_dir: &Path, identities: Arc<dyn Identities>) -> Result<Self> {
        let path = data_dir.join(STORE_FILE);
        let state = read_store(&path)?.unwrap_or_default();
        Ok(Self {
            identity_transition: Default::default(),
            path: Some(path),
            identities,
            state: Mutex::new(state),
        })
    }

    #[cfg(test)]
    fn in_memory(identities: Arc<dyn Identities>) -> Self {
        Self {
            identity_transition: Default::default(),
            path: None,
            identities,
            state: Mutex::new(MultiuserState::default()),
        }
    }

    /// The boundary simulation is active while more than one cloud identity
    /// exists; a single-user Host keeps its original behavior. The count is
    /// live, so deleting the last member identity restores personal mode.
    pub fn enabled(&self) -> bool {
        let state = self.state.lock().expect("cloud multi-user state poisoned");
        self.identities.cloud_identity_count() > 1 || self.identities.was_shared() || !state.retired_camps.is_empty() || !state.retired_agents.is_empty() || state.agents.values().any(|owner|owner!="owner") || state.camps.values().any(|camp|camp.owner_user_id!="owner" || camp.member_user_ids.iter().any(|id|id!="owner"))
    }

    /// A camp is visible to its owner and to every member user of the camp. A
    /// camp with no row belongs to the Host Owner alone: it was created while the
    /// Host was personal, or its owner identity was deleted, so the Owner keeps
    /// working in it and no member is ever granted an id the boundary never
    /// recorded.
    pub fn camp_visible(&self, user: &str, camp_id: &str) -> bool {
        let state = self.state.lock().expect("cloud multi-user state poisoned");
        match state.camps.get(camp_id) {
            Some(camp) => {
                camp.owner_user_id == user || camp.member_user_ids.iter().any(|id| id == user)
            }
            None => false,
        }
    }

    /// An agent is visible to its owning user only. An agent with no row is the
    /// Host Owner's, for the same reason an unrecorded camp is: the Owner's
    /// personal agents keep working after the first member is added, while a
    /// member never sees an agent the boundary did not record for it.
    pub fn agent_owned(&self, user: &str, agent_id: &str) -> bool {
        let state = self.state.lock().expect("cloud multi-user state poisoned");
        match state.agents.get(agent_id) {
            Some(owner) => owner == user,
            None => false,
        }
    }

    /// Member user list of one camp, but only for a user who can see it. An
    /// unrecorded camp has exactly the Host Owner as its member.
    pub fn visible_camp_members(&self, user: &str, camp_id: &str) -> Option<Vec<String>> {
        let state = self.state.lock().expect("cloud multi-user state poisoned");
        let Some(camp) = state.camps.get(camp_id) else {
            return None;
        };
        (camp.owner_user_id == user || camp.member_user_ids.iter().any(|id| id == user))
            .then(|| camp.member_user_ids.clone())
    }

    /// The immutable reserved slug is allocated by Core, not settable by a
    /// profile command. Only a direct members.list reply can provide this bit.
    pub fn backfill_builtin_from_core(&self, profiles: &[Value]) -> Result<()> {
        let mut seeds = profiles.iter().filter(|row| row["isBuiltinPiPrimary"].as_bool() == Some(true));
        let Some(seed) = seeds.next() else {return Ok(());};
        ensure!(seeds.next().is_none(), "ambiguous builtin identity");
        let id = seed["agentId"].as_str().context("missing builtin id")?;
        self.record_agent(id, crate::auth::CLOUD_OWNER_ID)
    }

    pub fn inventory_recorded(&self, rows:&[Value], key:&str, camps:bool) -> bool {
        let state=self.state.lock().expect("cloud multi-user state poisoned");
        rows.iter().all(|row| row[key].as_str().is_some_and(|id| valid_record_id(id) && if camps {state.camps.contains_key(id) || state.retired_camps.contains(id)} else {state.agents.contains_key(id) || state.retired_agents.contains(id)}))
    }

    /// Records the owner of a newly created camp. The creator is the owner and
    /// the first (and initially only) member.
    pub fn record_camp(&self, camp_id: &str, owner_user_id: &str) -> Result<()> {
        let mut guard = self.state.lock().expect("cloud multi-user state poisoned");
        let mut state = guard.clone();
        ensure!(valid_record_id(camp_id) && valid_cloud_user_id(owner_user_id) && !state.retired_camps.contains(camp_id), "invalid or retired camp");
        if state.camps.contains_key(camp_id) {
            ensure!(state.camps[camp_id].owner_user_id == owner_user_id, "camp owner mismatch");
            return Ok(());
        }
        state.camps.insert(
            camp_id.to_owned(),
            CampOwnership {
                owner_user_id: owner_user_id.to_owned(),
                member_user_ids: vec![owner_user_id.to_owned()],
            },
        );
        self.persist(&state)?;
        *guard = state;
        Ok(())
    }

    /// Records the owner of a newly created agent.
    pub fn record_agent(&self, agent_id: &str, owner_user_id: &str) -> Result<()> {
        let mut guard = self.state.lock().expect("cloud multi-user state poisoned");
        let mut state = guard.clone();
        ensure!(valid_record_id(agent_id) && valid_cloud_user_id(owner_user_id) && !state.retired_agents.contains(agent_id), "invalid or retired agent");
        if state.agents.contains_key(agent_id) {
            ensure!(state.agents[agent_id] == owner_user_id, "agent owner mismatch");
            return Ok(());
        }
        state
            .agents
            .insert(agent_id.to_owned(), owner_user_id.to_owned());
        self.persist(&state)?;
        *guard = state;
        Ok(())
    }

    /// Adds one cloud user to a camp. Only the camp's owner may add; unknown
    /// camps and foreign actors get small denials instead of distinctions.
    /// Adding an existing member is idempotent. A camp with no row yet is a
    /// personal-mode camp: the Host Owner adopts it as she shares it, and that
    /// adoption is the only grant it ever produces.
    pub fn add_camp_member(
        &self,
        camp_id: &str,
        acting_user: &str,
        member_user_id: &str,
    ) -> Result<AddMember> {
        let mut guard = self.state.lock().expect("cloud multi-user state poisoned");
        let mut state = guard.clone();
        let mut changed = false;
        let outcome = match state.camps.get_mut(camp_id) {
            None => AddMember::NotFound,
            Some(camp) if camp.owner_user_id != acting_user => AddMember::Denied,
            Some(camp) => {
                if !camp.member_user_ids.iter().any(|id| id == member_user_id) {
                    camp.member_user_ids.push(member_user_id.to_owned());
                    changed = true;
                }
                AddMember::Added {
                    member_user_ids: camp.member_user_ids.clone(),
                }
            }
        };
        if changed {
            self.persist(&state)?;
            *guard = state;
        }
        Ok(outcome)
    }

    /// Removes one cloud user from a camp. Only the camp's owner may remove, the
    /// camp's own owner row always stays listed, and unknown camps, foreign
    /// actors and non-members are one small denial. Removing a user who is not
    /// a member is idempotent.
    pub fn remove_camp_member(
        &self,
        camp_id: &str,
        acting_user: &str,
        member_user_id: &str,
    ) -> Result<RemoveMember> {
        let mut guard = self.state.lock().expect("cloud multi-user state poisoned");
        let mut state = guard.clone();
        let mut changed = false;
        let outcome = match state.camps.get_mut(camp_id) {
            None => RemoveMember::NotFound,
            // The camp's owner row is its ownership record, not an invitation: it
            // can be neither removed nor removed by anyone but that owner.
            Some(camp)
                if camp.owner_user_id != acting_user || camp.owner_user_id == member_user_id =>
            {
                RemoveMember::Denied
            }
            Some(camp) => {
                if let Some(index) = camp
                    .member_user_ids
                    .iter()
                    .position(|id| id == member_user_id)
                {
                    camp.member_user_ids.remove(index);
                    changed = true;
                }
                RemoveMember::Removed {
                    member_user_ids: camp.member_user_ids.clone(),
                }
            }
        };
        if changed {
            self.persist(&state)?;
            *guard = state;
        }
        Ok(outcome)
    }

    /// Drops every grant held by an identity that no longer exists: it leaves the
    /// member list of every camp, the camps it owned lose their record (so they
    /// fall back to the Host Owner instead of outliving the identity that made
    /// them), and its agents lose their owner row, which makes them the Owner's.
    /// Nothing is written when no record mentions the identity.
    pub fn forget_user(&self, user_id: &str) -> Result<()> {
        let mut guard = self.state.lock().expect("cloud multi-user state poisoned");
        let mut state = guard.clone();
        let mut changed = false;
        let camps: Vec<_> = state.camps.iter().filter(|(_,c)| c.owner_user_id == user_id).map(|(id,_)|id.clone()).collect();
        let agents: Vec<_> = state.agents.iter().filter(|(_,o)| o.as_str() == user_id).map(|(id,_)|id.clone()).collect();
        state.retired_camps.extend(camps);
        state.retired_agents.extend(agents);
        state.camps.retain(|_, camp| {
            let owned = camp.owner_user_id == user_id;
            let listed = camp.member_user_ids.len();
            camp.member_user_ids.retain(|id| id != user_id);
            changed |= owned || camp.member_user_ids.len() != listed;
            // An owned camp has no surviving owner, so its record goes with it.
            !owned
        });
        let agents = state.agents.len();
        state.agents.retain(|_, owner| owner != user_id);
        changed |= state.agents.len() != agents;
        if !changed {
            return Ok(());
        }
        self.persist(&state)?;
        *guard = state;
        Ok(())
    }

    /// Records ownership for the two creation operations of the acceptance
    /// chain from Core's raw command result.
    pub fn record_creations(
        &self,
        user: &str,
        operation: &Operation,
        result: Option<&Value>,
    ) -> Result<()> {
        let Some(result) = result else {
            return Ok(());
        };
        if !matches!(result["status"].as_str(),Some("applied"|"accepted")) {return Ok(());}
        let payload = &result["payload"];
        match operation {
            Operation::CampCreate => {
                self.record_camp(payload["threadId"].as_str().context("creation omitted camp id")?, user)?;
            }
            Operation::MemberCreate => {
                let agent_id = payload["agentId"]
                    .as_str()
                    .or_else(|| payload["profile"]["agentId"].as_str());
                self.record_agent(agent_id.context("creation omitted agent id")?, user)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Minimal admission for one authenticated operation. `owner` is the Host's
    /// own verdict for this Session, never a field the caller sent. Camp-scoped
    /// calls require a visible camp, agent-scoped calls require an owned agent,
    /// and Core's single-user notifications are replaced by empty projections.
    /// Operations outside the admission table stay admitted unchanged.
    pub fn gate(&self, user: &str, owner: bool, operation: &Operation, params: &Value) -> Gate {
        // The Host's machine, its filesystem and its global configuration are one
        // shared capability with no per-identity ownership record, so a member
        // never reaches them. This runs before the camp/agent checks: an operation
        // is either host-global or scoped, and a caller-supplied scope can never
        // promote one into the other.
        if !owner && matches!(operation,
            Operation::MemberRuntime | Operation::MemberClearRuntime | Operation::MemberAvatar |
            Operation::MemberRemovalPreview | Operation::MemberRemove | Operation::MemberCapabilitySet |
            Operation::MemberExecutionGet | Operation::MemberExecutionSave | Operation::MemberRunProjection |
            Operation::MemberEnvironmentGet | Operation::FindMessages | Operation::Replies | Operation::MessagesAround
        ) { return Gate::Deny; }
        if !owner && matches!(operation,Operation::CampDelete | Operation::CampRename | Operation::CampSetHidden)
            && !camp_scope(params).is_some_and(|id| self.state.lock().expect("ownership lock").camps.get(id).is_some_and(|camp| camp.owner_user_id == user)) {return Gate::Deny;}
        if !owner && matches!(operation,Operation::Send) {
            if ["execution","steerTargets","replyToThreadMessageId","replyToCampMessageId"].iter().any(|k|!params[*k].is_null())
                || ["sourceAttachments","quotes"].iter().any(|k|params.get(*k).is_some_and(|v|!v.as_array().is_some_and(Vec::is_empty)))
                || params.get("content").is_some_and(|v|!v["segments"].as_array().is_some_and(|segments|segments.iter().all(|s|s["kind"] == "text"))) {return Gate::Deny;}
        }
        if !owner && host_capability(operation) {
            return Gate::Deny;
        }
        match operation {
            Operation::CampOpen
            | Operation::CampEnter
            | Operation::Messages
            | Operation::Send
            | Operation::CampRename
            | Operation::CampSetHidden
            | Operation::CampDelete
            | Operation::CampExists
            | Operation::CampMemberTimeline
            | Operation::MessagesAround
            | Operation::Replies
            | Operation::UserAnchors
            | Operation::FindMessages => {
                // A missing id is denied as well; Core never sees the request.
                if camp_scope(params).is_some_and(|camp| self.camp_visible(user, camp)) {
                    Gate::Allow
                } else {
                    Gate::Deny
                }
            }
            Operation::Member
            | Operation::MemberUpdate
            | Operation::MemberAvatar
            | Operation::MemberRuntime
            | Operation::MemberClearRuntime
            | Operation::MemberRemovalPreview
            | Operation::MemberRemove
            | Operation::MemberCapabilityGet
            | Operation::MemberCapabilitySet
            | Operation::MemberExecutionGet
            | Operation::MemberExecutionSave
            | Operation::MemberRunProjection
            | Operation::MemberEnvironmentGet => {
                if agent_scope(params).is_some_and(|agent| self.agent_owned(user, agent)) {
                    Gate::Allow
                } else {
                    Gate::Deny
                }
            }
            Operation::SingleChatOpen => {
                // The conversation belongs to one agent inside one camp: the
                // requester must own the agent and see the camp.
                let visible = camp_scope(params).is_some_and(|camp| self.camp_visible(user, camp));
                let owned = agent_scope(params).is_some_and(|agent| self.agent_owned(user, agent));
                if visible && owned {
                    Gate::Allow
                } else {
                    Gate::Deny
                }
            }
            Operation::SingleChatSend => {
                // A camp alone does not prove ownership of a private conversation.
                Gate::Deny
            }
            Operation::NotificationInbox => Gate::Respond(json!({
                "schemaVersion": NOTIFICATION_SCHEMA_VERSION,
                "throughChangeSequence": 0,
                "unreadCount": 0,
                "items": [],
                "nextCursor": null
            })),
            Operation::NotificationChanges => {
                let after = params["afterChangeSequence"].as_i64().unwrap_or(0);
                Gate::Respond(json!({
                    "schemaVersion": NOTIFICATION_SCHEMA_VERSION,
                    "requestedAfterChangeSequence": after,
                    "nextChangeSequence": 0,
                    "throughChangeSequence": 0,
                    "taskCapability": {
                        "enabled": false,
                        "headsUpAfterSequence": 0,
                        "observedThroughChangeSequence": 0
                    },
                    "resetRequired": true,
                    "hasMore": false,
                    "changes": []
                }))
            }
            Operation::NotificationThreadInterruptions => Gate::Respond(json!({
                "throughChangeSequence": 0,
                "threads": []
            })),
            Operation::NotificationPreference => Gate::Respond(json!({
                "headsUpEnabled": false,
                "approvalHeadsUpEnabled": false,
                "userMentionHeadsUpEnabled": false,
                "turnCompletedHeadsUpEnabled": false,
                "turnIncompleteHeadsUpEnabled": false,
                "singleChatHeadsUpEnabled": false,
                "missionNeedsYouHeadsUpEnabled": false,
                "missionStatusHeadsUpEnabled": false,
                "taskStatusHeadsUpEnabled": false,
                "missionStatuses": [],
                "taskStatuses": [],
                "version": 0,
                "updatedAt": ""
            })),
            Operation::NotificationAcknowledge
            | Operation::NotificationAcknowledgeInterruptions
            | Operation::NotificationPreferenceUpdate
            | Operation::NotificationVisible => Gate::Respond(json!({
                "status": "applied",
                "code": "multiuser.notifications_unavailable",
                "payload": {}
            })),
            // Push configuration and egress are process-global: one Core holds one
            // Bark server, one subscription set and one ledger. A non-owner may not
            // read the owner's ledger or state, and may not replace the server a
            // banner would go to, so the read operations answer an empty projection
            // and the writes are denied before Core sees them.
            //
            // `push.config.generateVapid` mints the Host's own VAPID key pair — the
            // one every browser subscription is bound to — so it is denied here too:
            // Core refuses a non-owner independently, and this gate keeps the request
            // from reaching it at all. `keyManagementAllowed` is part of the empty
            // projection so a member's section never offers the gesture.
            Operation::PushStatusGet => Gate::Respond(json!({
                "webPushEnabled": false,
                "applicationServerKey": null,
                "subscriptionCount": 0,
                "thisDeviceSubscribed": false,
                "keyManagementAllowed": false,
                "vapidStored": false,
                "bark": {"server": null, "keyConfigured": false}
            })),
            Operation::PushLedgerList => Gate::Respond(json!({
                "entries": [],
                "capacity": PUSH_LEDGER_CAPACITY,
                "size": 0
            })),
            Operation::PushSubscriptionUpsert
            | Operation::PushSubscriptionRemove
            | Operation::PushConfigSave
            | Operation::PushConfigGenerateVapid
            | Operation::PushTestSend => Gate::Deny,
            Operation::Health | Operation::Members | Operation::MemberCreate | Operation::CampHiddenList => Gate::Allow,
            Operation::CampCreate if owner || (params["workspace"].is_null() && params["team"].is_null()
                && params["defaultLeadAgentId"].as_str().is_some_and(|id|self.agent_owned(user,id))
                && params["memberAgentIds"].as_array().is_some_and(|ids| !ids.is_empty() && ids.iter().all(|id|id.as_str().is_some_and(|id|self.agent_owned(user,id))))) => Gate::Allow,
            _ if owner => Gate::Allow,
            _ => Gate::Deny,
        }
    }

    /// Filters one Core response for the requesting user. Returns false when
    /// the whole response must be withheld.
    pub fn filter_response(&self, user: &str, operation: &Operation, result: &mut Value) -> bool {
        match operation {
            Operation::Navigation => {
                if let Some(group) = result.get_mut("quickChat") {
                    self.filter_thread_group(user, group);
                }
                if let Some(projects) = result.get_mut("projects").and_then(Value::as_array_mut) {
                    for project in projects {
                        self.filter_thread_group(user, project);
                    }
                }
            }
            Operation::NavigationCamps => self.filter_thread_rows(user, result),
            Operation::GroupCamps => self.filter_thread_page(user, result),
            Operation::CampHiddenList => {
                if let Some(camps) = result.as_array_mut() {
                    camps.retain(|camp| {
                        camp["id"]
                            .as_str()
                            .is_some_and(|id| self.camp_visible(user, id))
                    });
                }
            }
            Operation::Members => {
                if let Some(agents) = result.as_array_mut() {
                    agents.retain(|agent| {
                        agent["agentId"]
                            .as_str()
                            .is_some_and(|id| self.agent_owned(user, id))
                    });
                }
            }
            Operation::SingleChatList => {
                if let Some(conversations) = result.as_array_mut() {
                    conversations.retain(|conversation| {
                        conversation["agentId"]
                            .as_str()
                            .is_some_and(|id| self.agent_owned(user, id))
                    });
                }
            }
            Operation::SingleChatGet => {
                // Withhold the whole snapshot unless it belongs to the user's
                // own agent; an unexpected shape is also withheld.
                return result["conversation"]["agentId"]
                    .as_str()
                    .is_some_and(|id| self.agent_owned(user, id));
            }
            _ => {}
        }
        true
    }

    /// One navigation group: drop invisible threads and recount when the page
    /// shrank, so a group only counts what this user can see.
    fn filter_thread_group(&self, user: &str, group: &mut Value) {
        for key in ["recentThreads", "recentCamps"] {
            let dropped = match group.get_mut(key).and_then(Value::as_array_mut) {
                Some(threads) => {
                    let before = threads.len();
                    threads.retain(|thread| {
                        thread["id"]
                            .as_str()
                            .is_some_and(|camp| self.camp_visible(user, camp))
                    });
                    before != threads.len()
                }
                None => false,
            };
            if dropped {
                let visible = group[key].as_array().map_or(0, |threads| threads.len());
                group["totalCount"] = json!(visible);
            }
        }
    }

    /// One camp page: same drop, plus the page stops promising a next offset
    /// once entries disappeared from it.
    fn filter_thread_page(&self, user: &str, page: &mut Value) {
        for key in ["threads", "camps"] {
            let dropped = match page.get_mut(key).and_then(Value::as_array_mut) {
                Some(threads) => {
                    let before = threads.len();
                    threads.retain(|thread| {
                        thread["id"]
                            .as_str()
                            .is_some_and(|camp| self.camp_visible(user, camp))
                    });
                    before != threads.len()
                }
                None => false,
            };
            if dropped {
                let visible = page[key].as_array().map_or(0, |threads| threads.len());
                page["totalCount"] = json!(visible);
                if let Some(object) = page.as_object_mut() {
                    object.insert("nextOffset".into(), Value::Null);
                }
            }
        }
    }

    /// One explicit camp-rows projection: drop invisible rows.
    fn filter_thread_rows(&self, user: &str, rows: &mut Value) {
        for key in ["threads", "camps"] {
            if let Some(threads) = rows.get_mut(key).and_then(Value::as_array_mut) {
                threads.retain(|thread| {
                    thread["id"]
                        .as_str()
                        .is_some_and(|camp| self.camp_visible(user, camp))
                });
            }
        }
    }

    fn persist(&self, state: &MultiuserState) -> Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let stored = StoredMultiuser {
            version: 2,
            retired_camps:state.retired_camps.clone(),
            retired_agents:state.retired_agents.clone(),
            camps: state
                .camps
                .iter()
                .map(|(camp_id, camp)| {
                    (
                        camp_id.clone(),
                        StoredCampOwnership {
                            owner_user_id: camp.owner_user_id.clone(),
                            member_user_ids: camp.member_user_ids.clone(),
                        },
                    )
                })
                .collect(),
            agents: state
                .agents
                .iter()
                .map(|(agent_id, owner)| {
                    (
                        agent_id.clone(),
                        StoredAgentOwnership {
                            owner_user_id: owner.clone(),
                        },
                    )
                })
                .collect(),
        };
        let bytes = serde_json::to_vec(&stored).context("cloud multi-user store is invalid")?;
        ensure!(bytes.len() <= MAX_STORE_BYTES, "ownership store is full");
        atomic_write_private_bytes(path, &bytes)
            .map_err(|error| error.context("cloud multi-user store cannot be saved"))
    }
}

fn read_store(path: &Path) -> Result<Option<MultiuserState>> {
    // Same admission policy as the credential store: a link or a non-regular
    // object is never treated as an empty store.
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(anyhow::Error::from(error).context("cloud multi-user store is unavailable"));
        }
        Ok(metadata) => ensure!(
            metadata.is_file() && !metadata.file_type().is_symlink(),
            "cloud multi-user store path is invalid"
        ),
    }
    let mut bytes = Vec::new();
    open_private_read_file(path)?
        .take(MAX_STORE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .context("cloud multi-user store is unavailable")?;
    ensure!(
        bytes.len() <= MAX_STORE_BYTES,
        "cloud multi-user store exceeds the size limit"
    );
    // A damaged store fails closed: ownership must never be guessed.
    let stored: StoredMultiuser =
        serde_json::from_slice(&bytes).context("cloud multi-user store is invalid")?;
    ensure!(
        matches!(stored.version, 1 | 2),
        "cloud multi-user store version is unsupported"
    );
    let mut camps = HashMap::new();
    for (camp_id, camp) in stored.camps {
        ensure!(
            valid_record_id(&camp_id) && valid_cloud_user_id(&camp.owner_user_id),
            "cloud multi-user store is invalid"
        );
        let mut member_user_ids = Vec::new();
        for member in camp.member_user_ids {
            ensure!(
                valid_cloud_user_id(&member),
                "cloud multi-user store is invalid"
            );
            if !member_user_ids.contains(&member) {
                member_user_ids.push(member);
            }
        }
        camps.insert(
            camp_id,
            CampOwnership {
                owner_user_id: camp.owner_user_id,
                member_user_ids,
            },
        );
    }
    let mut agents = HashMap::new();
    for (agent_id, agent) in stored.agents {
        ensure!(
            valid_record_id(&agent_id) && valid_cloud_user_id(&agent.owner_user_id),
            "cloud multi-user store is invalid"
        );
        agents.insert(agent_id, agent.owner_user_id);
    }
    ensure!(stored.retired_camps.iter().all(|id|valid_record_id(id) && !camps.contains_key(id)) && stored.retired_agents.iter().all(|id|valid_record_id(id) && !agents.contains_key(id)), "invalid retired resource");
    Ok(Some(MultiuserState { camps, agents, retired_camps:stored.retired_camps,retired_agents:stored.retired_agents }))
}

fn valid_record_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_RECORD_ID_BYTES
        && id.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

fn id_at<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
}

/// Camp ids travel at the top of params or inside `command`, under the
/// `threadId`/`campId` aliases of Core's shared params structs.
fn unique_scope<'a>(params:&'a Value, keys:&[&str]) -> Option<&'a str> {
    let mut id=None;
    for object in [params,&params["command"]] { for key in keys { if let Some(value)=object.get(*key) { let candidate=value.as_str()?; if !valid_record_id(candidate) || id.is_some_and(|v|v!=candidate) {return None;} id=Some(candidate); } } }
    id
}
fn camp_scope(params:&Value)->Option<&str>{unique_scope(params,&["threadId","campId"])}
fn agent_scope(params:&Value)->Option<&str>{unique_scope(params,&["agentId","memberId","member"])}

/// Operations whose capability is the Host machine or its global configuration
/// rather than a camp or an agent. The sidecar holds no record that would prove
/// a member owns any of them, so a member never reaches Core or a node with one.
/// Camp- and agent-scoped operations are decided by the sidecar instead, never by
/// a scope the caller sent.
fn host_capability(operation: &Operation) -> bool {
    matches!(
        operation,
        // The Host's executor: a remote workspace is prepared and cleaned on one
        // of the Host's paired nodes, and a node has no per-identity owner row.
        Operation::MissionWorkspacePrepareRemote | Operation::MissionWorkspaceCleanup
        // Paths on the Host filesystem, and run artifacts whose run id alone never
        // proves which camp they belong to.
        | Operation::WorkspaceInspect | Operation::WorkspaceValidate
        | Operation::RunImages | Operation::RunFiles | Operation::RunDiagnostic
        // Skill library and the source files behind it.
        | Operation::SkillReconcile | Operation::SkillContent | Operation::SkillImportInspect
        | Operation::SkillGithubInspect | Operation::SkillImportCommit | Operation::SkillEnable
        | Operation::SkillMetadataSet | Operation::SkillGroupsSet | Operation::SkillDelete
        | Operation::Skills | Operation::Skill | Operation::SkillGroups | Operation::SkillCandidates
        | Operation::NativeSkillsList | Operation::NativeSkillsRead
        | Operation::ToolboxList | Operation::ToolboxRead | Operation::ToolboxSetMembers
        // MCP servers: one Host config, and it carries env/headers.
        | Operation::Mcp | Operation::McpCreate | Operation::McpUpdate | Operation::McpMembers
        | Operation::McpEnable | Operation::McpDelete | Operation::McpReveal | Operation::McpRepair
        | Operation::McpScan | Operation::McpImport
        // Runtime installs, startup environment, subsystems and model catalog.
        | Operation::RuntimeStartupGet | Operation::RuntimeStartupSave
        | Operation::RuntimeStartupInspect | Operation::RuntimeStartupCheck
        | Operation::RuntimeStatus | Operation::Installations | Operation::Subsystems
        | Operation::SubsystemRetry | Operation::RuntimeEnvironmentGet
        | Operation::RuntimeEnvironmentLegacyList | Operation::RuntimeEnvironmentLegacyGet
        | Operation::RuntimeEnvironmentLegacyAcknowledge | Operation::RuntimeEnsure
        | Operation::RuntimeCheck | Operation::RuntimeCatalog | Operation::RuntimeDiscover
        // Diagnostics, provider keys and the reconcile sweep.
        | Operation::DiagnosticsCheck | Operation::DiagnosticsExport
        | Operation::PiModelProviderGet | Operation::PiModelProviderSave | Operation::Reconcile
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_authority_can_activate_first_member_without_adopting_unknown_ids() {
        use loom_core::{core_data_dir_lock::CoreDataDirLease, database_admission::{AdmissionAssessment, DatabaseAdmission},db::Database,agent_profile::AgentProfileService};
        let root=std::env::temp_dir().join(format!("loom-first-member-{}",uuid::Uuid::new_v4()));
        let lease=CoreDataDirLease::acquire(&root).unwrap();
        let AdmissionAssessment::Initializable(ticket)=DatabaseAdmission::assess(&lease).unwrap() else {panic!("fresh authority expected")};
        let db=Database::initialize_new(*ticket).unwrap();
        let profiles=serde_json::to_value(AgentProfileService::default().list_profiles(&db).unwrap()).unwrap();
        let admin=crate::new_token().unwrap();
        let sessions=Arc::new(Sessions::new_with_cloud_users(&admin,crate::auth::CloudUsers::parse("")).unwrap());
        let store=Multiuser::open(&root,sessions.clone()).unwrap();
        let rows=profiles.as_array().unwrap();
        assert_eq!(rows.len(),1);
        store.backfill_builtin_from_core(rows).unwrap();
        assert!(store.inventory_recorded(rows,"agentId",false));
        assert!(!store.inventory_recorded(&[json!({"agentId":"unproved"})],"agentId",false));
        let owner=sessions.authorize_cloud_login(&admin).ok().unwrap();
        let (_,session)=sessions.issue_cloud(owner.generation,crate::new_token().unwrap(),&owner.user).ok().unwrap();
        sessions.create_cloud_member(&session,"first",None).ok().unwrap();
        assert!(store.enabled());
        assert!(!store.agent_owned("first",rows[0]["agentId"].as_str().unwrap()));
        drop(db); drop(lease); drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn operation(name: &str) -> Operation {
        serde_json::from_value(json!(name)).unwrap()
    }

    // Owns the ownership model: who can see which camp, who owns which agent,
    // and that only the camp owner may extend or shrink the member list.
    #[test]
    fn visibility_and_membership_follow_sidecar_ownership() {
        let store = Multiuser::in_memory(Arc::new(2usize));
        assert!(store.enabled());
        store.record_camp("camp-a", "owner").unwrap();
        store.record_agent("agent-a", "owner").unwrap();
        assert!(store.camp_visible("owner", "camp-a"));
        assert!(!store.camp_visible("boba", "camp-a"));
        // A camp with no row is the Owner's own personal camp; no member gets it.
        assert!(!store.camp_visible("owner", "camp-b"));
        assert!(!store.camp_visible("boba", "camp-b"));
        assert!(store.agent_owned("owner", "agent-a"));
        assert!(!store.agent_owned("boba", "agent-a"));
        assert!(!store.agent_owned("owner", "agent-b"));
        assert!(!store.agent_owned("boba", "agent-b"));
        // The owner adds boba; membership makes the camp visible to her.
        assert!(matches!(
            store.add_camp_member("camp-a", "owner", "boba").unwrap(),
            AddMember::Added { member_user_ids } if member_user_ids == ["owner", "boba"]
        ));
        assert!(store.camp_visible("boba", "camp-a"));
        assert_eq!(
            store.visible_camp_members("boba", "camp-a").unwrap(),
            ["owner", "boba"]
        );
        assert!(store.visible_camp_members("boba", "camp-b").is_none());
        // Only the camp owner may add members; a member never creates a row, so an
        // id no record mentions stays deniable for everyone but the Owner.
        assert!(matches!(
            store.add_camp_member("camp-a", "boba", "owner").unwrap(),
            AddMember::Denied
        ));
        assert!(matches!(
            store.add_camp_member("camp-b", "boba", "carol").unwrap(),
            AddMember::NotFound
        ));
        // Adding an existing member is idempotent.
        assert!(matches!(
            store.add_camp_member("camp-a", "owner", "boba").unwrap(),
            AddMember::Added { member_user_ids } if member_user_ids == ["owner", "boba"]
        ));
        // Removal mirrors admission: the camp owner decides, the camp's own
        // owner row is never removed, and only a member can be removed.
        assert!(matches!(
            store.add_camp_member("camp-a", "owner", "carol").unwrap(),
            AddMember::Added { member_user_ids } if member_user_ids == ["owner", "boba", "carol"]
        ));
        assert!(matches!(
            store.remove_camp_member("camp-a", "boba", "carol").unwrap(),
            RemoveMember::Denied
        ));
        assert!(matches!(
            store.remove_camp_member("camp-a", "owner", "owner").unwrap(),
            RemoveMember::Denied
        ));
        assert!(matches!(
            store.remove_camp_member("camp-b", "boba", "carol").unwrap(),
            RemoveMember::NotFound
        ));
        assert!(matches!(
            store.remove_camp_member("camp-a", "owner", "carol").unwrap(),
            RemoveMember::Removed { member_user_ids } if member_user_ids == ["owner", "boba"]
        ));
        assert!(!store.camp_visible("carol", "camp-a"));
        // Removing a user who is not a member is idempotent.
        assert!(matches!(
            store.remove_camp_member("camp-a", "owner", "carol").unwrap(),
            RemoveMember::Removed { member_user_ids } if member_user_ids == ["owner", "boba"]
        ));
        // A single-user Host never enables the boundary.
        assert!(!Multiuser::in_memory(Arc::new(1usize)).enabled());
        assert!(!Multiuser::in_memory(Arc::new(0usize)).enabled());
    }

    // Owns the live identity count: creating an identity turns the boundary on
    // and deleting the last one restores personal mode without a reopen.
    #[test]
    fn live_identity_count_opens_and_closes_the_boundary() {
        let count = Arc::new(AtomicUsize::new(1));
        let store = Multiuser::in_memory(count.clone());
        assert!(!store.enabled());
        count.store(2, Ordering::Relaxed);
        assert!(store.enabled());
        count.store(3, Ordering::Relaxed);
        assert!(store.enabled());
        count.store(1, Ordering::Relaxed);
        assert!(!store.enabled());
    }

    // Owns the identity lifecycle of the sidecar: a deleted identity keeps no
    // grant — it leaves every member list, the camps it owned lose their record
    // and fall back to the Host Owner, and its agents lose their owner row.
    #[test]
    fn forget_user_drops_every_grant_of_a_deleted_identity() {
        let store = Multiuser::in_memory(Arc::new(2usize));
        store.record_camp("camp-a", "owner").unwrap();
        store.add_camp_member("camp-a", "owner", "boba").unwrap();
        store.record_camp("camp-b", "boba").unwrap();
        store.record_agent("agent-a", "boba").unwrap();
        store.record_agent("agent-b", "owner").unwrap();
        store.forget_user("boba").unwrap();
        // The camp boba only belonged to keeps its owner and loses her row.
        assert_eq!(
            store.visible_camp_members("owner", "camp-a").unwrap(),
            ["owner"]
        );
        assert!(!store.camp_visible("boba", "camp-a"));
        // The camp boba owned has no record left, so it falls back to the Host
        // Owner — never to a member, and never to nobody who could still open it.
        assert!(!store.camp_visible("boba", "camp-b"));
        assert!(!store.camp_visible("owner", "camp-b"));
        assert!(store.visible_camp_members("owner", "camp-b").is_none());
        assert!(store.record_camp("camp-b", "owner").is_err());
        assert!(store.visible_camp_members("boba", "camp-b").is_none());
        // Her agent's row is gone too, which makes it the Host Owner's rather than
        // a row some member could still be matched against.
        assert!(!store.agent_owned("boba", "agent-a"));
        assert!(!store.agent_owned("owner", "agent-a"));
        assert!(store.record_agent("agent-a", "owner").is_err());
        assert!(store.agent_owned("owner", "agent-b"));
        // An identity no record mentions is a no-op, never an error.
        store.forget_user("carol").unwrap();
    }

    // Owns the sidecar durability: records survive a reopen, a missing file is
    // an empty store, and a damaged file fails closed.
    #[test]
    fn sidecar_persists_reopens_and_fails_closed_on_corruption() {
        let root =
            std::env::temp_dir().join(format!("rovai-multiuser-{}", crate::new_token().unwrap()));
        std::fs::create_dir_all(&root).unwrap();
        let store = Multiuser::open(&root, Arc::new(2usize)).unwrap();
        store.record_camp("camp-a", "owner").unwrap();
        store.record_agent("agent-a", "boba").unwrap();
        store.add_camp_member("camp-a", "owner", "boba").unwrap();
        drop(store);
        let reopened = Multiuser::open(&root, Arc::new(1usize)).unwrap();
        assert!(reopened.enabled()); // Existing foreign grants survive count changes.
        assert!(reopened.camp_visible("boba", "camp-a"));
        assert!(reopened.agent_owned("boba", "agent-a"));
        assert_eq!(
            reopened.visible_camp_members("boba", "camp-a").unwrap(),
            ["owner", "boba"]
        );
        // The sidecar carries no token material.
        let raw = std::fs::read_to_string(root.join(STORE_FILE)).unwrap();
        assert!(!raw.contains("token"));
        assert!(!raw.contains("Token"));
        drop(reopened);
        // A damaged store fails closed instead of reopening empty.
        std::fs::write(root.join(STORE_FILE), b"{broken").unwrap();
        assert!(Multiuser::open(&root, Arc::new(2usize)).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    // Owns the request gate: camp- and agent-scoped admission plus the empty
    // notification projections of multi-user mode.
    #[test]
    fn gate_denies_invisible_scopes_and_redirects_notifications() {
        let store = Multiuser::in_memory(Arc::new(2usize));
        store.record_camp("camp-a", "owner").unwrap();
        store.record_agent("agent-a", "owner").unwrap();
        // The owner sees her own camp.
        assert!(matches!(
            store.gate(
                "owner",
                true,
                &operation("camps.open"),
                &json!({"threadId": "camp-a"})
            ),
            Gate::Allow
        ));
        // A missing id, an unknown camp and a foreign camp are the same denial.
        for params in [
            json!({"threadId": "camp-b"}),
            json!({}),
            json!({"campId": "camp-a"}),
        ] {
            assert!(
                matches!(
                    store.gate("boba", false, &operation("camps.open"), &params),
                    Gate::Deny
                ),
                "{params}"
            );
        }
        // Command-scoped ids are honored (camps.enter sends command.threadId).
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("camps.enter"),
                &json!({"command": {"threadId": "camp-a"}})
            ),
            Gate::Deny
        ));
        store.add_camp_member("camp-a", "owner", "boba").unwrap();
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("camps.enter"),
                &json!({"command": {"threadId": "camp-a"}})
            ),
            Gate::Allow
        ));
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("camp.messages.send"),
                &json!({"threadId": "camp-a"})
            ),
            Gate::Allow
        ));
        // Agent-scoped operations are owner-only.
        assert!(matches!(
            store.gate(
                "owner",
                true,
                &operation("members.get"),
                &json!({"agentId": "agent-a"})
            ),
            Gate::Allow
        ));
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("members.get"),
                &json!({"agentId": "agent-a"})
            ),
            Gate::Deny
        ));
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("members.runtime.set"),
                &json!({"command": {"agentId": "agent-a"}})
            ),
            Gate::Deny
        ));
        assert!(matches!(
            store.gate(
                "owner",
                true,
                &operation("members.executionTarget.get"),
                &json!({"memberId": "agent-a"})
            ),
            Gate::Allow
        ));
        assert!(matches!(
            store.gate(
                "owner",
                true,
                &operation("members.runProjection.preview"),
                &json!({"member": "agent-a"})
            ),
            Gate::Allow
        ));
        // Single chat needs an owned agent inside a visible camp.
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("singleChat.open"),
                &json!({"command": {"threadId": "camp-a", "agentId": "agent-a"}})
            ),
            Gate::Deny
        ));
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("singleChat.send"),
                &json!({"command": {"threadId": "camp-a"}})
            ),
            Gate::Deny
        ));
        // Notifications answer with empty projections, never Core data.
        match store.gate("boba", false, &operation("notifications.inbox"), &json!({})) {
            Gate::Respond(value) => {
                assert_eq!(value["items"], json!([]));
                assert_eq!(value["unreadCount"], 0);
                assert_eq!(value["nextCursor"], json!(null));
            }
            _ => panic!("notifications.inbox must respond with an empty projection"),
        }
        match store.gate(
            "boba",
            false,
            &operation("notifications.changesSince"),
            &json!({"afterChangeSequence": 7}),
        ) {
            Gate::Respond(value) => {
                assert_eq!(value["requestedAfterChangeSequence"], 7);
                assert_eq!(value["changes"], json!([]));
                assert_eq!(value["resetRequired"], true);
            }
            _ => panic!("notifications.changesSince must respond with an empty projection"),
        }
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("notifications.threadInterruptions"),
                &json!({"threadIds": []})
            ),
            Gate::Respond(_)
        ));
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("notifications.acknowledge"),
                &json!({"command": {}})
            ),
            Gate::Respond(_)
        ));
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("notifications.preference.get"),
                &json!({})
            ),
            Gate::Respond(_)
        ));
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("notifications.preference.update"),
                &json!({"command": {}})
            ),
            Gate::Respond(_)
        ));
        // Unlisted operations keep flowing unchanged.
        assert!(matches!(
            store.gate("boba", false, &operation("health.check"), &json!({})),
            Gate::Allow
        ));
        assert!(matches!(
            store.gate("boba", false, &operation("camps.create"), &json!({})),
            Gate::Deny
        ));
        // Push is process-global: the owner's ledger is never projected to another
        // user, and only the owner may replace the server a banner would use.
        match store.gate("boba", false, &operation("push.status.get"), &json!({})) {
            Gate::Respond(value) => {
                assert_eq!(value["subscriptionCount"], 0);
                assert_eq!(value["thisDeviceSubscribed"], false);
                assert_eq!(value["bark"]["keyConfigured"], false);
                assert_eq!(value["bark"]["server"], json!(null));
                // A member is never offered the key-management gesture: the gate
                // answers no authority, and the section renders no button for it.
                assert_eq!(value["keyManagementAllowed"], false);
                assert_eq!(value["vapidStored"], false);
            }
            _ => panic!("push.status.get must respond with an empty projection"),
        }
        match store.gate("boba", false, &operation("push.ledger.list"), &json!({})) {
            Gate::Respond(value) => {
                assert_eq!(value["entries"], json!([]));
                assert_eq!(value["size"], 0);
                assert_eq!(value["capacity"], json!(PUSH_LEDGER_CAPACITY));
            }
            _ => panic!("push.ledger.list must respond with an empty projection"),
        }
        for method in [
            "push.subscription.upsert",
            "push.subscription.remove",
            "push.config.save",
            // Minting the Host's own VAPID pair is the owner's alone: a member must
            // never reach Core with it.
            "push.config.generateVapid",
            "push.test.send",
        ] {
            assert!(
                matches!(
                    store.gate("boba", false, &operation(method), &json!({})),
                    Gate::Deny
                ),
                "{method} must never reach Core from a non-owner"
            );
        }
    }

    // Owns the host-global boundary: the Host's machine, its filesystem and its
    // global settings stay with the Owner, and the Owner flag is the Host's own
    // verdict rather than a scope the caller sent.
    #[test]
    fn host_capability_is_owner_only_and_scoped_operations_keep_their_proof() {
        let store = Multiuser::in_memory(Arc::new(2usize));
        store.record_camp("camp-a", "owner").unwrap();
        store.record_agent("agent-a", "owner").unwrap();
        // A node, a Host path and a global setting are refused for a member and
        // still admitted unchanged for the Owner.
        for method in [
            "missions.workspace.prepareRemote",
            "missions.workspace.cleanup",
            "workspaces.inspect",
            "agentRunFileChanges.get",
            "skills.delete",
            "skills.content.read",
            "mcp.config.get",
            "runtime.environment.get",
            "pi.modelProvider.get",
            "diagnostics.export",
        ] {
            assert!(
                matches!(
                    store.gate("boba", false, &operation(method), &json!({})),
                    Gate::Deny
                ),
                "{method} is a host capability a member must not reach"
            );
            assert!(
                matches!(
                    store.gate("owner", true, &operation(method), &json!({})),
                    Gate::Allow
                ),
                "{method} must still reach Core for the Owner"
            );
        }
        // A scope the caller sends never promotes a host capability: the same
        // operation stays denied even while it names a visible camp and an owned
        // agent.
        assert!(matches!(
            store.gate(
                "owner",
                false,
                &operation("missions.workspace.prepareRemote"),
                &json!({"campId": "camp-a", "agentId": "agent-a"})
            ),
            Gate::Deny
        ));
        // The Owner flag is not a bypass for a scoped operation either: the camp
        // must still be visible and the agent still owned.
        store.add_camp_member("camp-a", "owner", "boba").unwrap();
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("camps.open"),
                &json!({"threadId": "camp-a"})
            ),
            Gate::Allow
        ));
        // The Owner's own flag never invents a member's grant: an id the boundary
        // did record belongs to the identity it names.
        store.record_agent("agent-b", "boba").unwrap();
        assert!(matches!(
            store.gate(
                "owner",
                true,
                &operation("members.get"),
                &json!({"agentId": "agent-b"})
            ),
            Gate::Deny
        ));
        // ...and an unrecorded camp is only ever the Owner's: the member who names
        // it is refused, while the Owner keeps the personal camp she already had.
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("camps.open"),
                &json!({"threadId": "camp-b"})
            ),
            Gate::Deny
        ));
        assert!(matches!(
            store.gate(
                "owner",
                true,
                &operation("camps.open"),
                &json!({"threadId": "camp-b"})
            ),
            Gate::Deny
        ));
    }

    // Owns the personal-mode transition the Owner sees: camps and agents created
    // before the boundary existed stay hers after the first member is added, and
    // no unrecorded id is ever granted to a member.
    #[test]
    fn personal_resources_stay_with_the_owner_when_the_boundary_turns_on() {
        // Personal mode: one identity, and the boundary skips every decision, so
        // nothing was ever recorded for the camps the Owner already had.
        let count = Arc::new(AtomicUsize::new(1));
        let store = Multiuser::in_memory(count.clone());
        assert!(!store.enabled());
        store.record_camp("personal-camp", "owner").unwrap();
        store.record_agent("personal-agent", "owner").unwrap();
        // The first member turns the boundary on.
        count.store(2, Ordering::Relaxed);
        assert!(store.enabled());
        // The Owner keeps her personal camp and agent; the member gets neither.
        assert!(store.camp_visible("owner", "personal-camp"));
        assert!(!store.camp_visible("boba", "personal-camp"));
        assert!(store.agent_owned("owner", "personal-agent"));
        assert!(!store.agent_owned("boba", "personal-agent"));
        assert_eq!(
            store.visible_camp_members("owner", "personal-camp").unwrap(),
            ["owner"]
        );
        assert!(store.visible_camp_members("boba", "personal-camp").is_none());
        // The Owner keeps working in it, and the member's request for the same id
        // never reaches Core.
        assert!(matches!(
            store.gate(
                "owner",
                true,
                &operation("camps.open"),
                &json!({"threadId": "personal-camp"})
            ),
            Gate::Allow
        ));
        assert!(matches!(
            store.gate(
                "boba",
                false,
                &operation("camps.open"),
                &json!({"threadId": "personal-camp"})
            ),
            Gate::Deny
        ));
        // Falling back to the Owner applies to unrecorded ids only: a recorded
        // camp a member owns is not the Owner's.
        store.record_camp("boba-camp", "boba").unwrap();
        assert!(store.camp_visible("boba", "boba-camp"));
        assert!(!store.camp_visible("owner", "boba-camp"));
        // Sharing the personal camp is the Owner's first row for it, written in the
        // same change: a member cannot create that row, and the adoption only ever
        // lists the Owner she already was plus the member she names.
        assert!(matches!(
            store.add_camp_member("personal-camp", "boba", "carol").unwrap(),
            AddMember::Denied
        ));
        assert!(matches!(
            store.add_camp_member("personal-camp", "owner", "boba").unwrap(),
            AddMember::Added { member_user_ids } if member_user_ids == ["owner", "boba"]
        ));
        assert!(store.camp_visible("boba", "personal-camp"));
        assert!(!store.camp_visible("carol", "personal-camp"));
        assert!(!store.agent_owned("boba", "personal-agent"));
    }

    // Owns the response filters and creation recording of the acceptance chain.
    #[test]
    fn response_filters_keep_visible_camps_and_owned_agents() {
        let store = Multiuser::in_memory(Arc::new(2usize));
        store.record_camp("camp-a", "owner").unwrap();
        store.record_agent("agent-a", "owner").unwrap();
        // A recorded row naming another identity is what a projection must drop;
        // an unrecorded id is the Owner's own personal resource (asserted below).
        store.record_agent("agent-b", "boba").unwrap();
        // Navigation snapshot: invisible camps vanish and groups recount.
        let mut snapshot = json!({
            "schemaVersion": 3,
            "quickChat": {"totalCount": 2, "recentThreads": [
                {"id": "camp-a", "title": "A"}, {"id": "camp-b", "title": "B"}]},
            "projects": [{"projectKey": "p", "totalCount": 2, "recentThreads": [
                {"id": "camp-a"}, {"id": "camp-b"}]}]
        });
        assert!(store.filter_response("boba", &operation("navigation.snapshot"), &mut snapshot));
        assert_eq!(snapshot["quickChat"]["recentThreads"], json!([]));
        assert_eq!(snapshot["quickChat"]["totalCount"], 0);
        assert_eq!(snapshot["projects"][0]["recentThreads"], json!([]));
        assert_eq!(snapshot["projects"][0]["totalCount"], 0);
        // The owner keeps her own camp and her unrecorded personal camp, so the
        // group still counts both: adding a member hides nothing from her.
        let mut owner_snapshot = json!({
            "schemaVersion": 3,
            "quickChat": {"totalCount": 2, "recentThreads": [
                {"id": "camp-a"}, {"id": "camp-b"}]}
        });
        store.filter_response(
            "owner",
            &operation("navigation.snapshot"),
            &mut owner_snapshot,
        );
        assert_eq!(
            owner_snapshot["quickChat"]["recentThreads"],
            json!([{"id": "camp-a"}])
        );
        assert_eq!(owner_snapshot["quickChat"]["totalCount"], 1);
        // Camp rows keep only what the asking identity can see.
        let mut rows = json!({"groupKeys": ["quick-chat"], "threads": [
            {"id": "camp-a"}, {"id": "camp-b"}]});
        store.filter_response("boba", &operation("navigation.camps"), &mut rows);
        assert_eq!(rows["threads"], json!([]));
        let mut owner_rows = json!({"groupKeys": ["quick-chat"], "threads": [
            {"id": "camp-a"}, {"id": "camp-b"}]});
        store.filter_response("owner", &operation("navigation.camps"), &mut owner_rows);
        assert_eq!(
            owner_rows["threads"],
            json!([{"id": "camp-a"}])
        );
        // A camp page whose entries all survived keeps its next offset, while a
        // page that lost one stops promising a later page.
        let mut page = json!({"totalCount": 2, "nextOffset": 2, "threads": [
            {"id": "camp-a"}, {"id": "camp-b"}]});
        store.filter_response("owner", &operation("navigation.groupCamps"), &mut page);
        assert_eq!(page["threads"], json!([{"id": "camp-a"}]));
        assert_eq!(page["totalCount"], 1);
        assert_eq!(page["nextOffset"], Value::Null);
        let mut boba_page = json!({"totalCount": 2, "nextOffset": 2, "threads": [
            {"id": "camp-a"}, {"id": "camp-b"}]});
        store.filter_response("boba", &operation("navigation.groupCamps"), &mut boba_page);
        assert_eq!(boba_page["threads"], json!([]));
        assert_eq!(boba_page["totalCount"], 0);
        assert_eq!(boba_page["nextOffset"], json!(null));
        // Hidden camps keep only visible camps.
        let mut hidden = json!([{"id": "camp-a"}]);
        store.filter_response("boba", &operation("camps.hiddenList"), &mut hidden);
        assert_eq!(hidden, json!([]));
        // The member roster keeps only owned agents: the Owner keeps her own and
        // never the agent recorded to another identity.
        let mut roster = json!([{"agentId": "agent-a"}, {"agentId": "agent-b"}]);
        store.filter_response("owner", &operation("members.list"), &mut roster);
        assert_eq!(roster, json!([{"agentId": "agent-a"}]));
        let mut boba_roster = json!([{"agentId": "agent-a"}]);
        store.filter_response("boba", &operation("members.list"), &mut boba_roster);
        assert_eq!(boba_roster, json!([]));
        // Single chat lists filter by agent ownership.
        let mut chats = json!([
            {"id": "c1", "agentId": "agent-a"},
            {"id": "c2", "agentId": "agent-b"}
        ]);
        store.filter_response("owner", &operation("singleChat.list"), &mut chats);
        assert_eq!(chats, json!([{"id": "c1", "agentId": "agent-a"}]));
        // A foreign agent's single chat snapshot is withheld entirely.
        let mut foreign =
            json!({"conversation": {"id": "c2", "agentId": "agent-b"}, "messages": []});
        assert!(!store.filter_response("owner", &operation("singleChat.get"), &mut foreign));
        let mut own = json!({"conversation": {"id": "c1", "agentId": "agent-a"}, "messages": []});
        assert!(store.filter_response("owner", &operation("singleChat.get"), &mut own));
        // Creation recording reads both known payload shapes.
        let camps_created = json!({"status": "applied", "payload": {"threadId": "camp-c"}});
        store
            .record_creations("owner", &operation("camps.create"), Some(&camps_created))
            .unwrap();
        assert!(store.camp_visible("owner", "camp-c"));
        let agents_created = json!({"status": "applied", "payload": {"agentId": "agent-c"}});
        store
            .record_creations("boba", &operation("members.create"), Some(&agents_created))
            .unwrap();
        assert!(store.agent_owned("boba", "agent-c"));
        let profile_shape =
            json!({"status": "applied", "payload": {"profile": {"agentId": "agent-d"}}});
        store
            .record_creations("boba", &operation("members.create"), Some(&profile_shape))
            .unwrap();
        assert!(store.agent_owned("boba", "agent-d"));
        assert_eq!(
            store.visible_camp_members("owner", "camp-c").unwrap(),
            ["owner"]
        );
    }
}
