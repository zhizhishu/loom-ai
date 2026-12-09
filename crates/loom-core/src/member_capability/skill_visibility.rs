//! PiBot@6741737 center-server/data/index.js:33-34 (VISIBILITY_SCOPES, isVisibleToBot), 结构对照。
//! rakazo@51ff52e apps/api/src/bots/taught-skills.ts:304, 结构对照。
//! mikka-current@250d2451 lib/factory/agent-profile-skills.db.test.ts:43-73 (personal vs shared), 结构对照。
use rusqlite::{OptionalExtension, params};

/// The single visibility decision shared by the member catalog and the Run's
/// source selection. `assigned` is one exact `skill_agent_assignment` hit.
pub(super) fn is_visible_to_agent(
    owner: Option<&str>,
    scope: &str,
    agent: &str,
    assigned: bool,
) -> bool {
    match scope {
        // Global entries are Library-wide; an unowned entry has no owner to exclude.
        "global" => true,
        "private" => owner.is_none_or(|owner| owner == agent),
        "assigned" => owner.is_none_or(|owner| owner == agent) || assigned,
        _ => false,
    }
}

/// Reads the recorded source row plus its assignment hit, so both surfaces judge
/// one Skill the same way and neither trusts a caller-supplied owner or scope.
pub(super) fn skill_is_visible_to_agent(
    connection: &rusqlite::Connection,
    skill_id: &str,
    agent: &str,
) -> rusqlite::Result<bool> {
    let recorded: Option<(Option<String>, String)> = connection
        .query_row(
            "SELECT owner_agent_id, visibility_scope FROM member_skill_source WHERE skill_id=?1",
            [skill_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((owner, scope)) = recorded else {
        return Ok(false);
    };
    let assigned: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM skill_agent_assignment WHERE skill_id=?1 AND agent_id=?2)",
        params![skill_id, agent],
        |row| row.get(0),
    )?;
    Ok(is_visible_to_agent(
        owner.as_deref(),
        &scope,
        agent,
        assigned,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn visibility_matches_upstream_for_owned_and_unowned_skills() {
        for scope in ["private", "assigned", "global"] {
            assert!(is_visible_to_agent(None, scope, "other", false));
            assert!(is_visible_to_agent(None, scope, "other", true));
            assert!(is_visible_to_agent(Some("owner"), scope, "owner", false));
            assert_eq!(
                is_visible_to_agent(Some("owner"), scope, "other", false),
                scope == "global"
            );
        }
        assert!(!is_visible_to_agent(
            Some("owner"),
            "invalid",
            "other",
            false
        ));
    }

    #[test]
    fn assigned_scope_admits_only_the_assignment_hit() {
        assert!(is_visible_to_agent(
            Some("owner"),
            "assigned",
            "other",
            true
        ));
        assert!(!is_visible_to_agent(
            Some("owner"),
            "assigned",
            "other",
            false
        ));
        // A private Skill ignores a stale assignment row left by an earlier scope.
        assert!(!is_visible_to_agent(
            Some("owner"),
            "private",
            "other",
            true
        ));
    }

    #[test]
    fn private_skill_visibility_excludes_other_agents() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE member_skill_source(skill_id TEXT, owner_agent_id TEXT, visibility_scope TEXT);
            CREATE TABLE skill_agent_assignment(skill_id TEXT, agent_id TEXT);
            INSERT INTO member_skill_source VALUES('s','A','private');",
        )
        .unwrap();
        assert!(skill_is_visible_to_agent(&db, "s", "A").unwrap());
        assert!(!skill_is_visible_to_agent(&db, "s", "B").unwrap());
        // An unregistered key is never visible, even to the recorded owner.
        assert!(!skill_is_visible_to_agent(&db, "absent", "A").unwrap());
        db.execute_batch(
            "UPDATE member_skill_source SET visibility_scope='assigned';
             INSERT INTO skill_agent_assignment VALUES('s','B');",
        )
        .unwrap();
        assert!(skill_is_visible_to_agent(&db, "s", "A").unwrap());
        assert!(skill_is_visible_to_agent(&db, "s", "B").unwrap());
        assert!(!skill_is_visible_to_agent(&db, "s", "C").unwrap());
        db.execute_batch("DELETE FROM skill_agent_assignment")
            .unwrap();
        assert!(!skill_is_visible_to_agent(&db, "s", "B").unwrap());
    }
}
