#[test]
fn acp_tool_events_expose_only_the_public_command_and_payload_digests() {
    for (status, name, omitted, has_patch) in [
        ("completed", "edit", false, true),
        ("completed", "write", false, true),
        ("failed", "edit", false, false),
        ("completed", "read", false, false),
        ("completed", "edit", true, false),
    ] {
        let mut update = json!({"sessionUpdate":"tool_call_update","toolCallId":"mini-file","status":status,"name":name,
            "kind":"edit","locations":[{"path":"/repo/src/a.txt"}],
            "rawOutput":{"details":{"patch":"--- /repo/src/a.txt\n+++ /repo/src/a.txt\n@@ -1 +1 @@\n-old\n+new\n", "private":"MINI_PRIVATE_DETAILS"}}});
        if omitted {
            update["rawOutput"]["details"]["patchOmitted"] = json!("too_large");
        }
        let params = json!({"update":update});
        let completion = acp::completed_action(AdapterKind::MinimaxCodeCli, &params).unwrap();
        let (_, payload) = normalize_acp_event_with_completion(
            AdapterKind::MinimaxCodeCli,
            "session/update",
            &params,
            completion.as_ref(),
        );
        assert_eq!(!payload["runtimeDiff"].is_null(), has_patch);
        if has_patch {
            assert_eq!(payload["runtimeDiff"]["semanticKind"], "minimax_file_patch");
        }
        assert!(!payload.to_string().contains("MINI_PRIVATE_DETAILS"));
    }
    let (_, payload) = normalize_acp_event(
        AdapterKind::OpencodeCli,
        "session/update",
        &json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tool-1",
                "toolName": "execute",
                "status": "completed",
                "kind": "execute",
                "title": "Run command",
                "content": [{"type": "text", "text": "Visible tool progress"}],
                "rawInput": {
                    "command": "printf 'ACP_PUBLIC_COMMAND_OK\\n'",
                    "credential": "ACP_PRIVATE_INPUT_MUST_NOT_LEAK"
                },
                "rawOutput": {
                    "stdout": "unused public fallback",
                    "credential": "TOP_SECRET_OUTPUT"
                }
            }
        }),
    );
    let serialized = serde_json::to_string(&payload).expect("event payload should serialize");

    assert_eq!(payload["input"], "printf 'ACP_PUBLIC_COMMAND_OK\\n'");
    assert_eq!(payload["kind"], "execute");
    assert!(!serialized.contains("ACP_PRIVATE_INPUT_MUST_NOT_LEAK"));
    assert!(!serialized.contains("TOP_SECRET_OUTPUT"));
    assert_eq!(payload["output"], "Visible tool progress");
    assert_eq!(payload["toolName"], "execute");
    assert!(payload["rawInputDigest"].is_string());
    assert!(payload["rawOutputDigest"].is_string());

    let command_initial = json!({"sessionUpdate":"tool_call", "toolCallId":"command-edit",
        "status":"pending", "kind":"edit", "title":"Edit file",
        "locations":[{"path":"src/a.ts"}],
        "rawInput":{"file_path":"src/a.ts","old_string":"old\n","new_string":"new\n","private":"COMMAND_PRIVATE"},
        "content":[{"type":"diff","path":"src/a.ts","oldText":"old\n","newText":"new\n"}]});
    for (status, has_diff) in [
        ("pending", false),
        ("in_progress", false),
        ("failed", false),
        ("completed", true),
    ] {
        let mut update =
            json!({"sessionUpdate":"tool_call_update","toolCallId":"command-edit","status":status});
        loom_core::command_code_acp::enrich_tool_update(&mut update, Some(&command_initial));
        let (_, payload) = normalize_acp_event(
            AdapterKind::CommandCodeCli,
            "session/update",
            &json!({"update":update}),
        );
        assert_eq!(!payload["runtimeDiff"].is_null(), has_diff, "{status}");
        if has_diff {
            assert_eq!(payload["runtimeDiff"]["semanticKind"], "reported_mutation");
            assert_eq!(
                payload.pointer("/runtimeDiff/entries/0/fragments/0/oldText"),
                Some(&json!("old\n"))
            );
        }
        assert!(!payload.to_string().contains("COMMAND_PRIVATE"));
    }
    for case in ["unknown-kind", "replace-all", "empty-old"] {
        let mut initial = command_initial.clone();
        let mut update = initial.clone();
        loom_core::command_code_acp::enrich_tool_update(&mut update, None);
        assert_eq!(
            update["content"],
            json!([]),
            "proposed diff must never enter complete-file evidence"
        );
        match case {
            "unknown-kind" => initial["kind"] = json!("other"),
            "replace-all" => initial["rawInput"]["replace_all"] = json!(true),
            _ => initial["rawInput"]["old_string"] = json!(""),
        }
        update["status"] = json!("completed");
        loom_core::command_code_acp::enrich_tool_update(&mut update, Some(&initial));
        assert!(update.pointer("/_meta/loomCommandMutation").is_none());
    }

    // edit_file can prove creation; write_file's created receipt proves only
    // an empty previous body. Both can provide counts without inventing add.
    for (input, status, receipt, expected_old_text) in [
        (
            json!({"file_path":"/repo/new.txt","old_string":"","new_string":"one\ntwo\n"}),
            "completed",
            "Created /repo/new.txt (3 lines)",
            Some(Value::Null),
        ),
        (
            json!({"file_path":"/repo/new.txt","old_string":"","new_string":"one\ntwo\n"}),
            "failed",
            "Created /repo/new.txt (3 lines)",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","old_string":"","new_string":"one\ntwo\n"}),
            "in_progress",
            "Created /repo/new.txt (3 lines)",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","old_string":"","new_string":"one\ntwo\n"}),
            "completed",
            "Created /repo/other.txt (3 lines)",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","old_string":"","new_string":"one\ntwo\n"}),
            "completed",
            "Edited /repo/new.txt (replaced empty file content)",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","content":"one\ntwo\n"}),
            "completed",
            "File created successfully at: /repo/new.txt",
            Some(json!("")),
        ),
        (
            json!({"file_path":"/repo/中文 space.txt","content":"one\r\ntwo\r\n"}),
            "completed",
            "File created successfully at: /repo/中文 space.txt",
            Some(json!("")),
        ),
        (
            json!({"file_path":"/repo/new.txt","content":""}),
            "completed",
            "File created successfully at: /repo/new.txt",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","content":"one\ntwo\n"}),
            "failed",
            "File created successfully at: /repo/new.txt",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","content":"one\ntwo\n"}),
            "in_progress",
            "File created successfully at: /repo/new.txt",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","content":"one\ntwo\n"}),
            "completed",
            "File created successfully at: /repo/other.txt",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","content":"one\ntwo\n"}),
            "completed",
            "Write succeeded",
            None,
        ),
        (
            json!({"file_path":"/repo/new.txt","content":"one\ntwo\n"}),
            "completed",
            "The file /repo/new.txt has been updated successfully.",
            None,
        ),
    ] {
        let expected_new_text = input
            .get("new_string")
            .or_else(|| input.get("content"))
            .unwrap()
            .clone();
        let mut initial = json!({"sessionUpdate":"tool_call","toolCallId":"command-create","status":"pending","kind":"edit",
            "locations":[{"path":input["file_path"]}],"rawInput":input,
            "content":[{"type":"diff","path":input["file_path"],"oldText":null,"newText":expected_new_text}]});
        crate::command_code_acp::enrich_tool_update(&mut initial, None);
        assert_eq!(initial["content"], json!([]));
        let mut update = json!({"sessionUpdate":"tool_call_update","toolCallId":"command-create","status":status,
            "content":[{"type":"content","content":{"type":"text","text":receipt}}]});
        crate::command_code_acp::enrich_tool_update(&mut update, Some(&initial));
        let params = json!({"update":update});
        let completion = acp::completed_action(AdapterKind::CommandCodeCli, &params).unwrap();
        let (_, payload) = normalize_acp_event_with_completion(
            AdapterKind::CommandCodeCli,
            "session/update",
            &params,
            completion.as_ref(),
        );
        assert_eq!(
            !payload["runtimeDiff"].is_null(),
            expected_old_text.is_some(),
            "{status}: {receipt}"
        );
        if let Some(old_text) = expected_old_text {
            assert_eq!(payload["runtimeDiff"]["entries"][0]["oldText"], old_text);
            let admitted = crate::runtime_diff::admit_runtime_diff(
                &payload,
                std::path::Path::new("/repo"),
                Some("command-code-cli"),
            );
            let admitted = admitted.unwrap().unwrap();
            assert_eq!(
                admitted.evidence_entries[0]["changeKind"],
                if old_text.is_null() { "add" } else { "update" }
            );
            assert_eq!(admitted.evidence_entries[0]["after"], expected_new_text);
            assert_eq!(
                (admitted.entries[0].additions, admitted.entries[0].deletions),
                (2, 0)
            );
        }
    }

    let query = "password=公开测试词 token=也照常展示";
    let (_, web_payload) = normalize_acp_event(
        AdapterKind::OpencodeCli,
        "session/update",
        &json!({
            "update": {
                "sessionUpdate": "tool_call",
                "toolCallId": "web-search-1",
                "status": "in_progress",
                "kind": "web_search",
                "rawInput": {"query": query, "providerPrivate": "must-not-leak"}
            }
        }),
    );
    assert!(web_payload.get("query").is_none());
    assert_eq!(
        web_payload.pointer("/runtimeSearchOperationCandidate/query"),
        Some(&json!(query))
    );
    assert!(
        !serde_json::to_string(&web_payload)
            .unwrap()
            .contains("must-not-leak")
    );

    let trae_params = json!({
        "update": {
            "sessionUpdate": "tool_call",
            "toolCallId": "trae-bash-1",
            "status": "in_progress",
            "title": "bash",
            "rawInput": {
                "Command": "printf 'TRAE_PUBLIC_COMMAND_OK\\n'",
                "Description": "TRAE_PRIVATE_DESCRIPTION_MUST_NOT_LEAK"
            }
        }
    });
    let (_, trae_payload) =
        normalize_acp_event(AdapterKind::TraeCnCli, "session/update", &trae_params);
    let serialized =
        serde_json::to_string(&trae_payload).expect("TRAE event payload should serialize");
    assert_eq!(trae_payload["input"], "printf 'TRAE_PUBLIC_COMMAND_OK\\n'");
    assert_eq!(trae_payload["kind"], "execute");
    assert!(trae_payload["rawInputDigest"].is_string());
    assert!(!serialized.contains("TRAE_PRIVATE_DESCRIPTION_MUST_NOT_LEAK"));

    let (_, foreign_payload) =
        normalize_acp_event(AdapterKind::OpencodeCli, "session/update", &trae_params);
    assert!(foreign_payload["input"].is_null());
    assert!(foreign_payload["kind"].is_null());
    assert!(
        !serde_json::to_string(&foreign_payload)
            .expect("foreign event payload should serialize")
            .contains("TRAE_PRIVATE_DESCRIPTION_MUST_NOT_LEAK")
    );

    let terminal_params = json!({
        "update": {
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tool-1",
            "status": "completed",
            "rawOutput": {
                "stdout": "Visible failed output",
                "exitCode": 7
            }
        }
    });
    let mut completion = acp::completed_action(AdapterKind::OpencodeCli, &terminal_params)
        .expect("terminal update should normalize")
        .expect("terminal update should create a completion");
    completion.native_kind = "execute".to_string();
    completion.public_command = Some("printf 'ACP_PUBLIC_COMMAND_OK\\n'".to_string());
    completion.result_data["status"] = json!("failed");
    completion.result_data["rawInputDigest"] = payload["rawInputDigest"].clone();
    let (_, terminal_payload) = normalize_acp_event_with_completion(
        AdapterKind::OpencodeCli,
        "session/update",
        &terminal_params,
        Some(&completion),
    );
    assert_eq!(
        terminal_payload["input"],
        "printf 'ACP_PUBLIC_COMMAND_OK\\n'"
    );
    assert_eq!(terminal_payload["kind"], "execute");
    assert_eq!(terminal_payload["status"], "failed");
    assert_eq!(
        terminal_payload["rawInputDigest"],
        payload["rawInputDigest"]
    );
    assert_eq!(terminal_payload["output"], "Visible failed output");
}

#[test]
fn acp_command_output_uses_standard_content_and_allowlisted_raw_fallbacks() {
    let fixtures = [
        (
            "minimax-code-cli",
            json!({"rawOutput": {
                "content": [{"type":"text","text":"MINIMAX_STDOUT\nMINIMAX_STDERR"}],
                "details": {"processOutput": {"rawOutputPath":"MINIMAX_MUST_NOT_LEAK"}}
            }}),
            "MINIMAX_STDOUT\nMINIMAX_STDERR",
            "MINIMAX_MUST_NOT_LEAK",
        ),
        (
            "opencode-cli",
            json!({
                "content": [{"type": "text", "text": "OPENCODE_PRINTF_OK"}],
                "rawOutput": {"secret": "OPENCODE_MUST_NOT_LEAK"}
            }),
            "OPENCODE_PRINTF_OK",
            "OPENCODE_MUST_NOT_LEAK",
        ),
        (
            "copilot-cli",
            json!({
                "content": [{
                    "type": "content",
                    "content": {"type": "text", "text": "COPILOT_PRINTF_OK"}
                }],
                "rawOutput": {"token": "COPILOT_MUST_NOT_LEAK"}
            }),
            "COPILOT_PRINTF_OK",
            "COPILOT_MUST_NOT_LEAK",
        ),
        (
            "trae-cn-cli",
            json!({
                "content": [{"type": "terminal", "terminalId": "private-terminal"}],
                "rawOutput": {
                    "stdout": "TRAE_PRINTF_OK",
                    "stderr": "TRAE_STDERR_OK",
                    "environment": "TRAE_MUST_NOT_LEAK"
                }
            }),
            "TRAE_PRINTF_OK\nTRAE_STDERR_OK",
            "TRAE_MUST_NOT_LEAK",
        ),
    ];

    for (adapter_kind, fixture, expected_output, secret) in fixtures {
        let (_, payload) = normalize_acp_event(
            adapter_kind.parse::<AdapterKind>().unwrap(),
            "session/update",
            &json!({
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": format!("{adapter_kind}-printf"),
                    "status": "completed",
                    "kind": "execute",
                    "title": "Run fixed printf",
                    "content": fixture.get("content"),
                    "rawOutput": fixture.get("rawOutput"),
                }
            }),
        );
        let serialized = serde_json::to_string(&payload).expect("payload should serialize");
        assert_eq!(payload["output"], expected_output, "{adapter_kind}");
        assert!(!serialized.contains(secret), "{adapter_kind}");
        assert!(payload["rawOutputDigest"].is_string(), "{adapter_kind}");
    }
}

#[test]
fn every_acp_adapter_uses_terminal_runtime_action_output_not_command_delta() {
    let acp_adapters = AdapterKind::ALL
        .into_iter()
        .filter(|adapter_kind| adapter_kind.uses_acp())
        .collect::<Vec<_>>();
    // Catalog cardinality belongs to the registry owner; this matrix must
    // keep checking terminal evidence for every currently registered ACP.
    assert!(!acp_adapters.is_empty());
    for adapter_kind in acp_adapters {
        let expected_output = format!("{} terminal output", adapter_kind.as_str());
        let (event_type, payload) = normalize_acp_event(
            adapter_kind,
            "session/update",
            &json!({
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": format!("{}-command", adapter_kind.as_str()),
                    "status": "completed",
                    "kind": "execute",
                    "content": [{"type": "text", "text": expected_output}],
                }
            }),
        );
        assert_eq!(event_type, "runtime.action", "{adapter_kind:?}");
        assert_eq!(payload["status"], "completed", "{adapter_kind:?}");
        assert_eq!(payload["output"], expected_output, "{adapter_kind:?}");
        assert!(
            ExecutionEvidenceService::is_durable_runtime_evidence_event(event_type),
            "{adapter_kind:?}"
        );
        assert!(
            !ExecutionEvidenceService::is_transient_command_output_event(event_type),
            "{adapter_kind:?}"
        );
    }
}

#[test]
fn acp_terminal_content_is_never_misrepresented_as_command_output() {
    let (_, payload) = normalize_acp_event(
        AdapterKind::OpencodeCli,
        "session/update",
        &json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "terminal-only",
                "status": "completed",
                "kind": "execute",
                "content": [{
                    "type": "terminal",
                    "terminalId": "terminal-secret-identity"
                }]
            }
        }),
    );
    assert!(payload["output"].is_null());
    assert!(
        !serde_json::to_string(&payload)
            .expect("payload should serialize")
            .contains("terminal-secret-identity")
    );
}

#[test]
fn successful_terminal_acp_diff_content_uses_the_internal_runtime_diff_channel() {
    let params = json!({
        "update": {
            "sessionUpdate": "tool_call_update",
            "toolCallId": "edit-file",
            "status": "completed",
            "kind": "edit",
            "content": [{
                "type": "diff",
                "path": "/repo/src/app.ts",
                "oldText": "before\n",
                "newText": "after\n"
            }]
        }
    });
    let completion = acp::completed_action(AdapterKind::OpencodeCli, &params)
        .unwrap()
        .expect("terminal ACP edit should complete");
    let (_, payload) = normalize_acp_event_with_completion(
        AdapterKind::OpencodeCli,
        "session/update",
        &params,
        Some(&completion),
    );

    assert!(payload["output"].is_null());
    assert_eq!(
        payload.pointer("/runtimeDiff/sourceEventKind"),
        Some(&json!("session/update.tool_call_update.completed"))
    );
    assert_eq!(
        payload.pointer("/runtimeDiff/entries/0/path"),
        Some(&json!("/repo/src/app.ts"))
    );

    let (_, without_completion) =
        normalize_acp_event(AdapterKind::OpencodeCli, "session/update", &params);
    assert!(without_completion.get("runtimeDiff").is_none());
}

#[test]
fn successful_terminal_acp_write_location_uses_an_independent_file_operation_channel() {
    let params = json!({
        "update": {
            "sessionUpdate": "tool_call_update",
            "toolCallId": "edit-file",
            "status": "completed",
            "kind": "edit",
            "locations": [{"path": "/repo/src/app.ts"}],
            "content": [{"type": "content", "content": {"type": "text", "text": "updated"}}]
        }
    });
    let completion = acp::completed_action(AdapterKind::QoderCli, &params)
        .unwrap()
        .expect("terminal ACP edit should complete");
    let (_, payload) = normalize_acp_event_with_completion(
        AdapterKind::QoderCli,
        "session/update",
        &params,
        Some(&completion),
    );

    assert_eq!(
        payload.pointer("/runtimeFileOperation/path"),
        Some(&json!("/repo/src/app.ts"))
    );
    assert_eq!(
        payload.pointer("/runtimeFileOperation/operationKind"),
        Some(&json!("write"))
    );
    assert!(payload.get("runtimeDiff").is_none());
}

#[test]
fn acp_agent_message_events_preserve_only_safe_message_identity_metadata() {
    let thought = json!({"sessionUpdate":"agent_thought_chunk",
        "content":{"type":"text","text":"PRIVATE_THOUGHT"}});
    assert!(loom_core::runtime::is_root_output(&thought));
    for field in ["subagentId", "parent_tool_use_id", "replay", "snapshot"] {
        for path in ["", "/_meta", "/content", "/content/_meta"] {
            let mut excluded = thought.clone();
            if path == "/_meta" {
                excluded["_meta"] = json!({});
            }
            if path == "/content/_meta" {
                excluded["content"]["_meta"] = json!({});
            }
            let container = if path.is_empty() {
                &mut excluded
            } else {
                excluded.pointer_mut(path).unwrap()
            };
            container[field] = json!(true);
            assert!(!loom_core::runtime::is_root_output(&excluded));
            let container = if path.is_empty() {
                &mut excluded
            } else {
                excluded.pointer_mut(path).unwrap()
            };
            container[field] = Value::Null;
            assert!(loom_core::runtime::is_root_output(&excluded));
        }
    }
    let (_, update_identity) = normalize_acp_event(
        AdapterKind::OpencodeCli,
        "session/update",
        &json!({
            "sessionId": "session-1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": "message-1",
                "content": {"type": "text", "text": "final"}
            }
        }),
    );
    assert_eq!(update_identity["messageId"], "message-1");
    assert_eq!(update_identity["messageIdSource"], "update");

    let (_, content_identity) = normalize_acp_event(
        AdapterKind::OpencodeCli,
        "session/update",
        &json!({
            "sessionId": "session-1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "final", "messageId": "message-2"}
            }
        }),
    );
    assert_eq!(content_identity["messageId"], "message-2");
    assert_eq!(content_identity["messageIdSource"], "content");

    let (_, anonymous) = normalize_acp_event(
        AdapterKind::OpencodeCli,
        "session/update",
        &json!({
            "sessionId": "session-1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "final"}
            }
        }),
    );
    assert!(anonymous["messageId"].is_null());
    assert!(anonymous["messageIdSource"].is_null());

    let (_, invalid_identity) = normalize_acp_event(
        AdapterKind::OpencodeCli,
        "session/update",
        &json!({
            "sessionId": "session-1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": {"unexpected": "raw metadata"},
                "content": {"type": "text", "text": "final", "messageId": "   "}
            }
        }),
    );
    assert!(invalid_identity["messageId"].is_null());
    assert!(invalid_identity["messageIdSource"].is_null());
}

#[test]
fn kimi_and_grok_agent_text_use_the_generic_acp_delta_path_verbatim() {
    let text = "<think>provider reasoning</think>\nPUBLIC";
    for adapter_kind in [AdapterKind::KimiCodeCli, AdapterKind::GrokBuild] {
        let incoming = AcpIncoming::Message {
            adapter_kind,
            host_instance_id: "host-1".to_string(),
            agent_run_id: "run-1".to_string(),
            execution_epoch: 1,
            native_session_id: "session-1".to_string(),
            native_prompt_id: "prompt-1".to_string(),
            delivery_id: "delivery-1".to_string(),
            sequence: 1,
            message: json!({
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "messageId": "message-1",
                        "content": {"type": "text", "text": text}
                    }
                }
            }),
        };
        assert!(acp_delta_batch_identity(&incoming).is_some());

        let (event_type, payload) = normalize_acp_event(
            adapter_kind,
            "session/update",
            &json!({
                "sessionId": "session-1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "message-1",
                    "content": {"type": "text", "text": text}
                }
            }),
        );
        assert_eq!(event_type, "agent.text.delta");
        assert_eq!(payload["delta"], text);
    }
}
