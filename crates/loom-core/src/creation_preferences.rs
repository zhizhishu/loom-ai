//! Shared creation choices. Legacy Custom values are imported without creating a Team.
use crate::{
    db::Database,
    teams::{Roster, get_on_connection},
};
use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, io::Read, path::Path};

#[derive(Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    pub new_conversation_defaults: Option<Roster>,
    #[serde(default)]
    pub new_conversation_team_id: Option<String>,
    pub new_conversation_defaults_require_confirmation: bool,
    pub one_click_new_conversation_enabled: bool,
    #[serde(default)]
    pub owner_permissions: BTreeMap<String, String>,
    #[serde(default)]
    pub bot_control_modes: BTreeMap<String, String>,
}

impl Snapshot {
    fn validate(&self) -> Result<()> {
        if let Some(roster) = &self.new_conversation_defaults {
            roster.validate()?;
        }
        if let Some(id) = &self.new_conversation_team_id {
            anyhow::ensure!(
                !id.is_empty() && id.chars().count() <= 200,
                "Invalid default Team"
            );
        } else if self.new_conversation_defaults.is_none() {
            anyhow::ensure!(
                !self.one_click_new_conversation_enabled
                    && !self.new_conversation_defaults_require_confirmation,
                "Custom members are missing"
            );
        }
        for (key, value) in &self.owner_permissions {
            anyhow::ensure!(
                valid_owner_permission(key, value),
                "Invalid owner permission"
            );
        }
        for (agent_id, mode) in &self.bot_control_modes {
            anyhow::ensure!(
                !agent_id.is_empty()
                    && agent_id.chars().count() <= 200
                    && matches!(mode.as_str(), "ask" | "full"),
                "Invalid Bot control mode"
            );
        }
        Ok(())
    }

    fn selected_available(&self, connection: &Connection) -> Result<bool> {
        let roster = match &self.new_conversation_team_id {
            Some(id) => get_on_connection(connection, id)?.map(|team| team.roster),
            None => self.new_conversation_defaults.clone(),
        };
        match roster {
            Some(roster) => roster.available(connection),
            None => Ok(false),
        }
    }
}

fn read(connection: &Connection) -> Result<Option<Snapshot>> {
    let json: Option<String> = connection
        .query_row(
            "SELECT state_json FROM creation_preferences WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    json.map(|text| Ok(serde_json::from_str(&text)?))
        .transpose()
}

fn write(connection: &Connection, snapshot: &Snapshot) -> Result<()> {
    connection.execute(
        "INSERT INTO creation_preferences(singleton,state_json) VALUES(1,?1)
        ON CONFLICT(singleton) DO UPDATE SET state_json=excluded.state_json",
        [serde_json::to_string(snapshot)?],
    )?;
    Ok(())
}

pub(crate) fn clear_deleted_team(connection: &Connection, id: &str) -> Result<()> {
    if let Some(mut saved) = read(connection)?
        && saved.new_conversation_team_id.as_deref() == Some(id)
    {
        saved.new_conversation_team_id = None;
        saved.one_click_new_conversation_enabled = false;
        saved.new_conversation_defaults_require_confirmation = false;
        write(connection, &saved)?;
    }
    Ok(())
}

pub fn owner_permission(data_dir: &Path, key: &str) -> Option<String> {
    let database_path = data_dir.join("loom.sqlite");
    if !database_path.exists() {
        return None;
    }
    rusqlite::Connection::open(database_path)
        .ok()
        .and_then(|connection| {
            connection
                .query_row(
                    "SELECT json_extract((SELECT state_json FROM creation_preferences WHERE singleton=1), ?1)",
                    [format!("$.ownerPermissions.{key}")],
                    |row| row.get::<_, Option<String>>(0),
                )
                .ok()
                .flatten()
        })
}

pub(crate) fn valid_owner_permission(key: &str, value: &str) -> bool {
    match key {
        "install_dependency" | "network" => matches!(value, "allow" | "ask" | "deny"),
        "write_outside_repo" | "workspace_run" => matches!(value, "ask" | "deny"),
        "computer_use" | "git_push" => matches!(value, "allow" | "deny"),
        _ => false,
    }
}

/// Workspace execution never inherits the legacy Bot `full` override.
/// A missing preference asks; malformed persisted authority fails closed.
pub(crate) fn workspace_run_permission(connection: &Connection) -> Result<&'static str> {
    let saved = read(connection)?;
    match saved
        .as_ref()
        .and_then(|snapshot| snapshot.owner_permissions.get("workspace_run"))
    {
        None => Ok("ask"),
        Some(mode) if mode == "ask" => Ok("ask"),
        Some(mode) if mode == "deny" => Ok("deny"),
        Some(_) => anyhow::bail!("Invalid workspace execution permission"),
    }
}

pub fn bot_control_mode(data_dir: &Path, agent_id: &str) -> String {
    let database_path = data_dir.join("loom.sqlite");
    if !database_path.exists() {
        return "ask".to_string();
    }
    rusqlite::Connection::open(database_path)
        .ok()
        .and_then(|connection| {
            connection
                .query_row(
                    "SELECT state_json FROM creation_preferences WHERE singleton=1",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .ok()
        })
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| {
            value["botControlModes"][agent_id]
                .as_str()
                .map(str::to_owned)
        })
        .filter(|mode| matches!(mode.as_str(), "ask" | "full"))
        .unwrap_or_else(|| "ask".to_string())
}

pub fn set_bot_control_mode(data_dir: &Path, agent_id: &str, mode: &str) -> Result<()> {
    anyhow::ensure!(
        !agent_id.is_empty() && matches!(mode, "ask" | "full"),
        "Invalid Bot control mode"
    );
    let connection = rusqlite::Connection::open(data_dir.join("loom.sqlite"))?;
    let text: Option<String> = connection
        .query_row(
            "SELECT state_json FROM creation_preferences WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let mut value = text
        .as_deref()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .unwrap_or_else(|| {
            serde_json::json!({
                "newConversationDefaults": null,
                "newConversationDefaultsRequireConfirmation": false,
                "oneClickNewConversationEnabled": false,
                "ownerPermissions": {},
                "botControlModes": {}
            })
        });
    if !value
        .get("botControlModes")
        .is_some_and(|item| item.is_object())
    {
        value["botControlModes"] = serde_json::json!({});
    }
    value["botControlModes"][agent_id] = serde_json::Value::String(mode.to_string());
    connection.execute(
        "INSERT INTO creation_preferences(singleton,state_json) VALUES(1,?1)
        ON CONFLICT(singleton) DO UPDATE SET state_json=excluded.state_json",
        [serde_json::to_string(&value)?],
    )?;
    Ok(())
}

pub fn execute(
    root: &Path,
    database: &mut Database,
    method: &str,
    params: Value,
) -> Result<(Value, bool)> {
    let tx = database.connection_mut().transaction()?;
    let mut saved = read(&tx)?;
    // The old file remains untouched for recovery. Once the row exists it is never reread.
    if saved.is_none() {
        match std::fs::File::open(root.join("new-conversation-preferences.json")) {
            Ok(file) => {
                let mut bytes = Vec::new();
                file.take(65_537).read_to_end(&mut bytes)?;
                anyhow::ensure!(
                    bytes.len() <= 65_536,
                    "Creation preferences exceed the size limit"
                );
                let mut legacy: Snapshot = serde_json::from_slice(&bytes)?;
                legacy.new_conversation_team_id = None;
                legacy.validate()?;
                write(&tx, &legacy)?;
                saved = Some(legacy);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
    }
    let mut next = saved.clone().unwrap_or_default();
    match method {
        "preferences.newConversation.get" | "preferences.ownerPermissions.get" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Empty {}
            let _: Empty = serde_json::from_value(params)?;
            let value = serde_json::to_value(next)?;
            tx.commit()?;
            return Ok((value, false));
        }
        "preferences.ownerPermissions.set" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Set {
                key: String,
                value: String,
            }
            let input: Set = serde_json::from_value(params)?;
            anyhow::ensure!(
                valid_owner_permission(&input.key, &input.value),
                "Invalid owner permission"
            );
            next.owner_permissions.insert(input.key, input.value);
        }
        "preferences.newConversation.initialize" => {
            let mut legacy: Snapshot = serde_json::from_value(params)?;
            legacy.new_conversation_team_id = None;
            legacy.validate()?;
            if saved.is_none() {
                next = legacy;
            }
        }
        "preferences.newConversation.setDefaults" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Set {
                defaults: Roster,
                enable_one_click: bool,
            }
            let input: Set = serde_json::from_value(params)?;
            input.defaults.validate()?;
            anyhow::ensure!(
                input.defaults.available(&tx)?,
                "Custom members are unavailable"
            );
            next.new_conversation_defaults = Some(input.defaults);
            next.new_conversation_team_id = None;
            next.new_conversation_defaults_require_confirmation = false;
            next.one_click_new_conversation_enabled |= input.enable_one_click;
        }
        "preferences.newConversation.setTeam" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Set {
                team_id: Option<String>,
                #[serde(default)]
                enable_one_click: bool,
            }
            let input: Set = serde_json::from_value(params)?;
            if let Some(id) = &input.team_id {
                let team = get_on_connection(&tx, id)?.context("Team is unavailable")?;
                anyhow::ensure!(team.roster.available(&tx)?, "Team members are unavailable");
            }
            next.new_conversation_team_id = input.team_id;
            next.new_conversation_defaults_require_confirmation = false;
            let available = next.selected_available(&tx)?;
            anyhow::ensure!(
                !input.enable_one_click || available,
                "Default members are unavailable"
            );
            next.one_click_new_conversation_enabled =
                available && (next.one_click_new_conversation_enabled || input.enable_one_click);
        }
        "preferences.newConversation.setOneClick" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Set {
                enabled: bool,
            }
            let input: Set = serde_json::from_value(params)?;
            if input.enabled {
                anyhow::ensure!(
                    !next.new_conversation_defaults_require_confirmation
                        && next.selected_available(&tx)?,
                    "Default members require confirmation"
                );
            }
            next.one_click_new_conversation_enabled = input.enabled;
        }
        "preferences.newConversation.invalidate" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Invalidate {
                expected_defaults: Option<Roster>,
                #[serde(default)]
                expected_team_id: Option<String>,
            }
            let input: Invalidate = serde_json::from_value(params)?;
            if next.new_conversation_defaults == input.expected_defaults
                && next.new_conversation_team_id == input.expected_team_id
                && (next.new_conversation_defaults.is_some()
                    || next.new_conversation_team_id.is_some())
                && !next.selected_available(&tx)?
            {
                next.new_conversation_defaults_require_confirmation = true;
            }
        }
        _ => anyhow::bail!("Unsupported creation preference operation"),
    }
    next.validate()?;
    let changed = saved.as_ref() != Some(&next);
    if changed {
        write(&tx, &next)?;
    }
    tx.commit()?;
    Ok((serde_json::to_value(next)?, changed))
}

#[cfg(test)]
mod workspace_run_tests {
    use super::*;

    #[test]
    fn workspace_execution_defaults_to_ask_and_never_accepts_unbounded_allow() {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch("CREATE TABLE creation_preferences(singleton INTEGER PRIMARY KEY, state_json TEXT NOT NULL)").unwrap();
        assert_eq!(workspace_run_permission(&connection).unwrap(), "ask");
        for mode in ["ask", "deny"] {
            assert!(valid_owner_permission("workspace_run", mode));
            let mut snapshot = Snapshot::default();
            snapshot
                .owner_permissions
                .insert("workspace_run".into(), mode.into());
            snapshot.validate().unwrap();
            write(&connection, &snapshot).unwrap();
            assert_eq!(workspace_run_permission(&connection).unwrap(), mode);
        }
        for mode in ["allow", "full", "", "scoped"] {
            assert!(!valid_owner_permission("workspace_run", mode));
            let mut snapshot = Snapshot::default();
            snapshot
                .owner_permissions
                .insert("workspace_run".into(), mode.into());
            assert!(snapshot.validate().is_err());
            write(&connection, &snapshot).unwrap();
            assert!(workspace_run_permission(&connection).is_err());
        }
        connection
            .execute("UPDATE creation_preferences SET state_json='{bad'", [])
            .unwrap();
        assert!(workspace_run_permission(&connection).is_err());
    }
}
