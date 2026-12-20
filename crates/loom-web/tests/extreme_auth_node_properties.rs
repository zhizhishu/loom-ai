//! In-process public WebSessions contracts. The identity store (account status,
//! invite restrictions/expiration) and websocket Hub are private; login tickets
//! below are session credentials, not account invitations. No server is started.

use loom_web::{WebSessions, new_token};
use std::collections::BTreeSet;

struct SplitMix64(u64);

impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Member {
    Unused,
    Live,
    Deleted,
}

#[test]
fn cloud_roster_preserves_one_live_owner_across_member_changes() {
    for seed in 0..128 {
        let mut rng = SplitMix64(seed);
        let token = new_token().unwrap();
        let sessions = WebSessions::new(&token).unwrap();
        let generation = sessions.authorize_login(&token).unwrap();
        let (owner_token, owner) = sessions.issue(generation, new_token().unwrap()).unwrap();
        let owner_role = sessions.cloud_user(&owner).role;
        let mut slots = [Member::Unused; 8];
        for step in 0..48 {
            let i = (rng.next() % slots.len() as u64) as usize;
            let id = format!("member-{i}");
            match rng.next() % 5 {
                0 | 1 => {
                    let result = sessions.create_cloud_member(&owner, &id, Some(&id));
                    match slots[i] {
                        Member::Unused => {
                            assert_eq!(result.unwrap().user.id, id);
                            slots[i] = Member::Live;
                        }
                        Member::Live => {
                            assert_eq!(result.unwrap_err().code(), "cloud_member_exists")
                        }
                        Member::Deleted => {
                            assert_eq!(result.unwrap_err().code(), "cloud_member_id_reserved")
                        }
                    }
                }
                2 => {
                    let result = sessions.delete_cloud_member(&owner, &id);
                    if slots[i] == Member::Unused {
                        assert_eq!(result.unwrap_err().code(), "resource_not_found");
                    } else {
                        assert_eq!(result.unwrap().user_id, id);
                        slots[i] = Member::Deleted;
                    }
                }
                3 => assert_eq!(
                    sessions
                        .delete_cloud_member(&owner, "owner")
                        .unwrap_err()
                        .code(),
                    "fixed_cloud_identity"
                ),
                _ => assert!(sessions.revoke_user_sessions("owner").is_err()),
            }

            let roster = sessions.cloud_users();
            let owners: Vec<_> = roster
                .iter()
                .filter(|user| user.role == owner_role)
                .collect();
            assert_eq!(owners.len(), 1, "seed {seed} step {step}");
            assert_eq!(owners[0].id, "owner", "seed {seed} step {step}");
            assert!(
                sessions
                    .authenticate(&owner_token)
                    .unwrap()
                    .is_cloud_owner()
            );
            let mut expected = BTreeSet::from(["owner".to_owned()]);
            for (j, state) in slots.iter().enumerate() {
                if *state == Member::Live {
                    expected.insert(format!("member-{j}"));
                }
            }
            assert_eq!(roster.len(), expected.len(), "seed {seed} step {step}");
            let actual = roster
                .into_iter()
                .map(|user| user.id)
                .collect::<BTreeSet<_>>();
            assert_eq!(actual, expected, "seed {seed} step {step}");
        }
    }
}

#[test]
fn member_login_tickets_are_single_use_and_revocation_is_subject_local() {
    for seed in 0..128 {
        let mut rng = SplitMix64(seed);
        let token = new_token().unwrap();
        let sessions = WebSessions::new(&token).unwrap();
        let generation = sessions.authorize_login(&token).unwrap();
        let (_, owner) = sessions.issue(generation, new_token().unwrap()).unwrap();
        let mut ids = [format!("a-{}", rng.next()), format!("b-{}", rng.next())];
        if rng.next() & 1 != 0 {
            ids.swap(0, 1);
        }
        for id in &ids {
            sessions.create_cloud_member(&owner, id, None).unwrap();
        }
        let subject = &ids[0];
        let peer = &ids[1];
        let ticket = sessions.login_ticket_for_user(subject).unwrap();
        let peer_ticket = sessions.login_ticket_for_user(peer).unwrap();
        let grant = sessions.authorize_ticket(&ticket).unwrap();
        assert_eq!(grant.user_id(), subject);
        let (member_token, member) = sessions.issue_ticket(grant, new_token().unwrap()).unwrap();
        assert_eq!(member.cloud_user_id, *subject);
        assert!(!member.is_cloud_owner());
        assert!(sessions.authenticate(&member_token).is_some());
        assert!(sessions.authorize_ticket(&ticket).is_err(), "seed {seed}");

        let outstanding = sessions.login_ticket_for_user(subject).unwrap();
        if rng.next() & 1 == 0 {
            sessions.delete_cloud_member(&owner, subject).unwrap();
        } else {
            sessions.revoke_user_sessions(subject).unwrap();
        }
        assert!(sessions.authenticate(&member_token).is_none());
        assert!(
            sessions.authorize_ticket(&outstanding).is_err(),
            "seed {seed}"
        );
        let peer_grant = sessions.authorize_ticket(&peer_ticket).unwrap();
        let (_, peer_session) = sessions
            .issue_ticket(peer_grant, new_token().unwrap())
            .unwrap();
        assert_eq!(peer_session.cloud_user_id, *peer);
        assert!(!peer_session.is_cloud_owner());
        assert!(sessions.is_live(&owner));
    }
}
