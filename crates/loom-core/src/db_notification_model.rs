//! Test-only retained notification facts; never upgrades a database schema.
use super::*;

/// Synthetic old CampTurn producers exercise runtime hydration/ack/retention.
/// TEMP triggers do not change the durable baseline or participate in admission.
pub(crate) fn install_historical_fact_fixture(connection: &Connection) {
    connection
        .execute_batch(
            r#"
CREATE TEMP TRIGGER historical_fixture_notification_camp_turn_terminal_insert
            AFTER INSERT ON camp_turn
            WHEN NEW.status IN ('completed', 'failed', 'cancelled')
              AND NOT (NEW.status = 'cancelled' AND NEW.cancel_requested_at IS NOT NULL)
            BEGIN
                UPDATE notification_change_clock
                SET current_sequence = current_sequence + 1 WHERE singleton = 1;

                INSERT INTO notification_episode(
                    id, aggregation_key, recipient_user_id, kind, camp_id,
                    camp_turn_id, source_message_id, approval_generation,
                    version, attention_revision, created_change_sequence,
                    last_change_sequence, sort_at, created_at, updated_at
                ) VALUES (
                    lower(hex(randomblob(16))), 'turn:local_user:' || NEW.id,
                    'local_user', 'collaboration', NEW.camp_id, NEW.id, NULL, NULL,
                    0, 0,
                    (SELECT current_sequence FROM notification_change_clock WHERE singleton = 1),
                    (SELECT current_sequence FROM notification_change_clock WHERE singleton = 1),
                    COALESCE(NEW.ended_at, NEW.updated_at),
                    COALESCE(NEW.ended_at, NEW.updated_at),
                    COALESCE(NEW.ended_at, NEW.updated_at)
                ) ON CONFLICT(aggregation_key) DO NOTHING;

                INSERT INTO notification_occurrence(
                    id, episode_id, recipient_user_id, semantic,
                    source_type, source_id, source_revision, camp_id,
                    camp_turn_id, source_message_id, approval_id,
                    admitted_episode_version, admitted_attention_revision,
                    admitted_change_sequence, occurred_at
                )
                SELECT lower(hex(randomblob(16))), episode.id, 'local_user',
                       CASE NEW.status WHEN 'completed' THEN 'turn_completed'
                            WHEN 'failed' THEN 'turn_failed' ELSE 'turn_incomplete' END,
                       'camp_turn', NEW.id, NEW.version, NEW.camp_id,
                       NEW.id, NULL, NULL, episode.version + 1,
                       episode.attention_revision + 1,
                       clock.current_sequence, COALESCE(NEW.ended_at, NEW.updated_at)
                FROM notification_episode AS episode
                JOIN notification_change_clock AS clock ON clock.singleton = 1
                WHERE episode.aggregation_key = 'turn:local_user:' || NEW.id
                ON CONFLICT(
                    recipient_user_id, semantic, source_type, source_id, source_revision
                ) DO NOTHING;
            END;

CREATE TEMP TRIGGER historical_fixture_notification_camp_turn_terminal_update
            AFTER UPDATE OF status ON camp_turn
            WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled')
              AND NEW.status IN ('completed', 'failed', 'cancelled')
              AND NOT (NEW.status = 'cancelled' AND NEW.cancel_requested_at IS NOT NULL)
            BEGIN
                UPDATE notification_change_clock
                SET current_sequence = current_sequence + 1 WHERE singleton = 1;

                INSERT INTO notification_episode(
                    id, aggregation_key, recipient_user_id, kind, camp_id,
                    camp_turn_id, source_message_id, approval_generation,
                    version, attention_revision, created_change_sequence,
                    last_change_sequence, sort_at, created_at, updated_at
                ) VALUES (
                    lower(hex(randomblob(16))), 'turn:local_user:' || NEW.id,
                    'local_user', 'collaboration', NEW.camp_id, NEW.id, NULL, NULL,
                    0, 0,
                    (SELECT current_sequence FROM notification_change_clock WHERE singleton = 1),
                    (SELECT current_sequence FROM notification_change_clock WHERE singleton = 1),
                    COALESCE(NEW.ended_at, NEW.updated_at),
                    COALESCE(NEW.ended_at, NEW.updated_at),
                    COALESCE(NEW.ended_at, NEW.updated_at)
                ) ON CONFLICT(aggregation_key) DO NOTHING;

                INSERT INTO notification_occurrence(
                    id, episode_id, recipient_user_id, semantic,
                    source_type, source_id, source_revision, camp_id,
                    camp_turn_id, source_message_id, approval_id,
                    admitted_episode_version, admitted_attention_revision,
                    admitted_change_sequence, occurred_at
                )
                SELECT lower(hex(randomblob(16))), episode.id, 'local_user',
                       CASE NEW.status WHEN 'completed' THEN 'turn_completed'
                            WHEN 'failed' THEN 'turn_failed' ELSE 'turn_incomplete' END,
                       'camp_turn', NEW.id, NEW.version, NEW.camp_id,
                       NEW.id, NULL, NULL, episode.version + 1,
                       episode.attention_revision + 1,
                       clock.current_sequence, COALESCE(NEW.ended_at, NEW.updated_at)
                FROM notification_episode AS episode
                JOIN notification_change_clock AS clock ON clock.singleton = 1
                WHERE episode.aggregation_key = 'turn:local_user:' || NEW.id
                ON CONFLICT(
                    recipient_user_id, semantic, source_type, source_id, source_revision
                ) DO NOTHING;
            END;
"#,
        )
        .unwrap();
}
