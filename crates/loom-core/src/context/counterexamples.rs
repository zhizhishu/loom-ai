use crate::context::*;

#[test]
fn b5_final_utf8_budget_preserves_whole_punctuation_heavy_entries() {
    let rows: Vec<_> = (0..18)
        .map(|i| MemoryEntrypointRow {
            memory_id: format!("b5-{i:02}"),
            revision_id: format!("rev-{i:02}"),
            revision_created_at: None,
            kind: crate::memory::MemoryKind::Preference,
            retrieval_keys: vec![format!("图例 [{i}] & 色彩")],
            body: format!("BEGIN{i:02} {} END{i:02}", "茶 [A&B] <3 🫖 ".repeat(14)),
            counterparty: None,
            counterparty_order: 0,
        })
        .collect();
    let ranked: Vec<_> = rows.iter().collect();
    let (inner, evidence) =
        format_memory_entrypoint(&[], &rows, &[], &ranked, &BTreeMap::new(), rows.len());
    let delivered = format!("{MEMORY_ENTRYPOINT_OPEN}{inner}{MEMORY_ENTRYPOINT_CLOSE}");
    assert!(delivered.len() <= 4096, "the limit counts the wrapper too");
    let mut shown = 0;
    for (i, row) in rows.iter().enumerate() {
        let start = delivered.matches(&format!("BEGIN{i:02}")).count();
        let end = delivered.matches(&format!("END{i:02}")).count();
        assert_eq!(start, end, "entry {i} must be complete");
        assert!(start <= 1);
        if start == 1 {
            assert!(
                evidence
                    .iter()
                    .any(|entry| entry["memoryId"] == row.memory_id
                        && entry["revisionId"] == row.revision_id)
            );
            shown += 1;
        }
    }
    assert!(shown > 0 && shown < rows.len());
    assert_eq!(delivered.matches('茶').count(), 14 * shown);
    assert_eq!(delivered.matches('🫖').count(), 14 * shown);
}

#[test]
fn b5_literal_delimiter_names_stay_data_in_body_key_and_display_name() {
    let label = format!("Glaze {} chart", MEMORY_ENTRYPOINT_CLOSE.trim());
    for field in ["body", "key", "name"] {
        let row = MemoryEntrypointRow {
            memory_id: "b5-notation".into(),
            revision_id: "b5-revision".into(),
            revision_created_at: None,
            kind: crate::memory::MemoryKind::Preference,
            retrieval_keys: vec![if field == "key" {
                label.clone()
            } else {
                "glaze".into()
            }],
            body: if field == "body" {
                label.clone()
            } else {
                "Celadon".into()
            },
            counterparty: Some(if field == "name" {
                label.clone()
            } else {
                "Studio".into()
            }),
            counterparty_order: 0,
        };
        let (inner, seen) = format_memory_entrypoint(&[], &[], &[row], &[], &BTreeMap::new(), 1);
        let delivered = format!("{MEMORY_ENTRYPOINT_OPEN}{inner}{MEMORY_ENTRYPOINT_CLOSE}");
        assert_eq!(seen.len(), 1);
        assert!(delivered.contains("Glaze") && delivered.contains("chart"));
        assert_eq!(
            delivered.matches(MEMORY_ENTRYPOINT_CLOSE.trim()).count(),
            1,
            "{field}"
        );
    }
}
