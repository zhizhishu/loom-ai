//! Computer transport over the authenticated node WebSocket.
//!
//! This is routing only: it never captures, never injects and never decides
//! consent. Every request is fenced to the connection generation its caller
//! authenticated against — checked in the same critical section that registers
//! the waiter, and the same generation is sent under — and every reply is
//! fenced to the generation of the socket it arrived on. A frame produced by a
//! replaced socket can never be handed to a caller that asked the new one, and a
//! request admitted for a replaced socket is refused instead of being delivered
//! to its replacement. There is no second scheduler: the work happens on the
//! node, and this module only correlates bounded request/response pairs.
use super::{Hub, Inner};
use loom_protocol::ServerMessage;
use loom_protocol::computer::{
    COMPUTER_VERSION, ComputerCodeV1, ComputerDeviceV1, ComputerFrameChunkV1,
    ComputerFrameHeaderV1, ComputerOpV1, ComputerReplyV1, ComputerRequestV1, MAX_FRAME_BYTES,
};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

/// Pending computer requests allowed per node at once.
pub(crate) const MAX_COMPUTER_WAITS: usize = 4;
/// One operation, including a capture, measured from dispatch.
///
/// This is the Host's *whole-request* bound: the node answers inside it or the outcome
/// becomes unknown. It is deliberately unchanged. The Host's outer blocking section is
/// 14 s as well, and that section also has to pay for the Host's own gate wait (7 s)
/// before the provider is called at all, so raising this deadline could only ever be
/// abandoned earlier by the outer bound.
///
/// What the Host can do here is state the requirement the node has to meet: one
/// *absolute local* budget per request, measured from the moment the node starts
/// handling it, small enough that the Host's gate wait plus that budget plus the reply
/// still fit inside the outer section — for the Shower (virtual screen) path that means
/// the admission wait, the blocking queue, the operation gate, the sidecar phase it
/// needs and its cancellation/cleanup reserve, all inside one cap. The node's helper
/// invocation for the physical path is bounded at 5 s, but its input mutex queue is a
/// separate wait that the same number does not cover.
///
/// The Host cannot verify any of this. The wire carries no absolute deadline and no
/// cancellation field, a blocking section may contain more than one provider call, and
/// work already queued on the blocking pool is not visible from here. The requirement
/// below is therefore a declaration to coordinate against, not a guarantee that no
/// node action can land after the Host gives up; the arithmetic that keeps the Host's
/// own numbers consistent is pinned in this module's tests.
pub(crate) const COMPUTER_DEADLINE: Duration = Duration::from_secs(14);

/// A completed operation. `png` is present only for a capture that delivered
/// every chunk it announced.
pub(crate) struct ComputerOutcome {
    pub(crate) reply: ComputerReplyV1,
    pub(crate) png: Option<Vec<u8>>,
}

pub(super) struct ComputerWait {
    pub(super) node_id: String,
    pub(super) generation: u64,
    pub(super) deadline: Instant,
    pub(super) request: ComputerRequestV1,
    pub(super) header: Option<ComputerFrameHeaderV1>,
    /// The device the node answered with, kept with the header so the completed
    /// frame reports the same screen it was captured from. Dropping it here made
    /// every remote capture fail the provider's shape check even though the node
    /// had named a real device.
    pub(super) device: Option<ComputerDeviceV1>,
    pub(super) next_seq: u32,
    pub(super) png: Vec<u8>,
    pub(super) done: Option<oneshot::Sender<ComputerOutcome>>,
}

impl ComputerWait {
    fn matches(&self, node_id: &str, generation: u64) -> bool {
        self.node_id == node_id && self.generation == generation
    }
}

/// Blocking entry point used by the provider, which already runs inside a
/// `spawn_blocking` section. The async body owns every Tokio mutex for exactly
/// one critical section, so no guard is ever held across an await.
pub(crate) fn request_blocking(
    hub: &Arc<Hub>,
    node_id: &str,
    expected_generation: u64,
    request: ComputerRequestV1,
    budget: Duration,
) -> Result<ComputerOutcome, &'static str> {
    let handle = tokio::runtime::Handle::try_current().map_err(|_| "computer_busy")?;
    handle.block_on(hub.computer_request(node_id, expected_generation, request, budget))
}

impl Hub {
    /// Send one closed operation to a node and wait for its bounded reply.
    ///
    /// `expected_generation` is the connection the caller authenticated against,
    /// not merely the connection that happens to be current now. It is checked
    /// in the same critical section that reads the node and registers the waiter,
    /// and that same generation is the one the frame is sent under, so a request
    /// built for a socket that has since been replaced can never be registered
    /// and sent on its replacement — not even when the reconnect lands between a
    /// caller's own pre-check and this call.
    pub(crate) async fn computer_request(
        &self,
        node_id: &str,
        expected_generation: u64,
        request: ComputerRequestV1,
        budget: Duration,
    ) -> Result<ComputerOutcome, &'static str> {
        request.validate().map_err(code_text)?;
        let request_id = request.request_id.clone();
        // Only an input can have an external side effect whose reply was lost.
        // Capture/info/release keep their existing retirement code.
        let is_input = matches!(&request.op, ComputerOpV1::Input { .. });
        let (generation, rx) = {
            let mut inner = self.inner.lock().await;
            if inner.revoked.contains(node_id) {
                return Err("token_revoked");
            }
            let now = Instant::now();
            // A caller that vanished without a reply leaves only an expired
            // entry behind; nothing is inferred from it.
            inner.computer_waits.retain(|_, wait| wait.deadline > now);
            if inner.computer_waits.contains_key(&request_id) {
                return Err("computer_request_conflict");
            }
            if inner
                .computer_waits
                .values()
                .filter(|wait| wait.node_id == node_id)
                .count()
                >= MAX_COMPUTER_WAITS
            {
                return Err("computer_busy");
            }
            let node = inner.nodes.get(node_id).ok_or("node_offline")?;
            if node.outbound.is_none() {
                return Err("node_offline");
            }
            // The fence: this node is live, but it is not the connection this
            // request was built for. A replaced socket must refuse rather than
            // be handed the operation, and the check has to happen here — under
            // the same lock that registers the waiter — because a caller's own
            // pre-check cannot be atomic with this registration.
            if node.generation != expected_generation {
                return Err("node_connection_changed");
            }
            if !node.computer_versions.contains(&COMPUTER_VERSION) {
                return Err("computer_version_unsupported");
            }
            // The registered and sent generation is the caller's, never a value
            // re-read here: both are the same connection by the check above.
            let generation = expected_generation;
            let (tx, rx) = oneshot::channel();
            inner.computer_waits.insert(
                request_id.clone(),
                ComputerWait {
                    node_id: node_id.to_owned(),
                    generation,
                    deadline: now + budget,
                    request: request.clone(),
                    header: None,
                    device: None,
                    next_seq: 1,
                    png: Vec::new(),
                    done: Some(tx),
                },
            );
            (generation, rx)
        };
        // The send is fenced again inside `send_node_message_generation`, which
        // re-checks the connection generation and the advertised capability. It
        // is handed the generation the fence above accepted, so a reconnect that
        // lands between registration and delivery is refused there as well.
        if let Err(code) = self
            .send_node_message_generation(
                node_id,
                generation,
                ServerMessage::Computer { request },
                false,
            )
            .await
        {
            self.abandon_computer_wait(node_id, &request_id);
            return Err(code);
        }
        match tokio::time::timeout(budget, rx).await {
            Ok(Ok(outcome)) => Ok(outcome),
            // A dropped sender means the waiter was retired by a disconnect or a
            // revocation after the frame was queued. An input may therefore have
            // reached the node: report unconfirmed, never success and never the
            // same code as a call that failed before send.
            Ok(Err(_)) if is_input => Err("computer_input_unconfirmed"),
            Ok(Err(_)) => Err("node_offline"),
            Err(_) => {
                self.abandon_computer_wait(node_id, &request_id);
                Err("computer_timeout")
            }
        }
    }

    /// Current connection generation for a node that advertises computer.
    pub(crate) async fn computer_generation(&self, node_id: &str) -> Option<u64> {
        let inner = self.inner.lock().await;
        inner
            .nodes
            .get(node_id)
            .filter(|node| {
                node.outbound.is_some() && node.computer_versions.contains(&COMPUTER_VERSION)
            })
            .map(|node| node.generation)
    }

    fn abandon_computer_wait(&self, node_id: &str, request_id: &str) {
        // A waiter that cannot be retired here is retired by the deadline prune.
        if let Ok(mut inner) = self.inner.try_lock()
            && inner
                .computer_waits
                .get(request_id)
                .is_some_and(|wait| wait.node_id == node_id)
        {
            inner.computer_waits.remove(request_id);
        }
    }

    /// Accept a reply frame from the node that owns the waiter. A capture reply
    /// only installs a header; its pixels arrive as separately fenced chunks.
    pub(super) async fn handle_computer_reply(
        &self,
        node_id: &str,
        generation: u64,
        reply: ComputerReplyV1,
    ) {
        let mut inner = self.inner.lock().await;
        let request_id = reply.request_id.clone();
        let Some((matches, valid)) = inner.computer_waits.get(&request_id).map(|wait| {
            (
                wait.matches(node_id, generation),
                reply.validate_for(&wait.request).is_ok(),
            )
        }) else {
            return;
        };
        if !matches {
            return;
        }
        if !valid {
            inner.computer_waits.remove(&request_id);
            return;
        }
        match reply.frame {
            Some(header) => {
                if header.validate().is_err() {
                    inner.computer_waits.remove(&request_id);
                    return;
                }
                let device = reply.device.clone();
                if let Some(wait) = inner.computer_waits.get_mut(&request_id) {
                    wait.header = Some(header);
                    wait.device = device;
                    wait.next_seq = 1;
                    wait.png.clear();
                }
            }
            None => {
                if let Some(wait) = inner.computer_waits.remove(&request_id)
                    && let Some(done) = wait.done
                {
                    let _ = done.send(ComputerOutcome { reply, png: None });
                }
            }
        }
    }

    /// Accept one chunk. Strictly ordered, bounded, and discarded when the
    /// connection generation no longer matches.
    pub(super) async fn handle_computer_chunk(
        &self,
        node_id: &str,
        generation: u64,
        chunk: ComputerFrameChunkV1,
    ) {
        let mut inner = self.inner.lock().await;
        let request_id = chunk.request_id.clone();
        let Some((matches, header, expected_seq)) =
            inner.computer_waits.get(&request_id).map(|wait| {
                (
                    wait.matches(node_id, generation),
                    wait.header,
                    wait.next_seq,
                )
            })
        else {
            return;
        };
        if !matches {
            return;
        }
        let Some(header) = header else {
            // A chunk before any header cannot belong to a capture we asked for.
            inner.computer_waits.remove(&request_id);
            return;
        };
        if chunk.validate_for(&header).is_err() || chunk.seq != expected_seq {
            inner.computer_waits.remove(&request_id);
            return;
        }
        let Ok(decoded) = decode_chunk(&chunk, &header) else {
            inner.computer_waits.remove(&request_id);
            return;
        };
        let Some(mut wait) = inner.computer_waits.remove(&request_id) else {
            return;
        };
        // Over the declared bound: drop the waiter so the caller sees an unknown
        // outcome instead of a truncated image presented as a real screen.
        if wait.png.len() + decoded.len() > MAX_FRAME_BYTES as usize {
            return;
        }
        wait.png.extend_from_slice(&decoded);
        wait.next_seq = expected_seq.saturating_add(1);
        if chunk.seq != header.chunk_count {
            inner.computer_waits.insert(request_id, wait);
            return;
        }
        if wait.png.len() != header.total_bytes as usize {
            return;
        }
        if let Some(done) = wait.done {
            let reply = ComputerReplyV1 {
                version: COMPUTER_VERSION,
                request_id: wait.request.request_id.clone(),
                code: ComputerCodeV1::Ok,
                // The device travels with the completed frame: the provider needs the
                // same screen identity the node captured, not a blank one.
                device: wait.device,
                frame: Some(header),
                // The Host assembles this reply itself from validated chunks, so there
                // is no node-side diagnosis to forward. `None` is the honest answer:
                // nothing was observed here beyond the frame that just completed.
                diagnostics: None,
            };
            let _ = done.send(ComputerOutcome {
                reply,
                png: Some(wait.png),
            });
        }
    }
}

fn decode_chunk(
    chunk: &ComputerFrameChunkV1,
    header: &ComputerFrameHeaderV1,
) -> Result<Vec<u8>, ComputerCodeV1> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let decoded = STANDARD
        .decode(chunk.data.as_bytes())
        .map_err(|_| ComputerCodeV1::InvalidRequest)?;
    if decoded.len() > header.chunk_bytes as usize {
        return Err(ComputerCodeV1::InvalidRequest);
    }
    Ok(decoded)
}

fn code_text(code: ComputerCodeV1) -> &'static str {
    code.code()
}

/// Retire every pending computer request owned by a node. Called on detach and
/// on revoke, so a caller never waits out a full deadline for a socket that is
/// already gone.
pub(super) fn fail_computer_waiters(inner: &mut Inner, node_id: &str) {
    let ids: Vec<String> = inner
        .computer_waits
        .iter()
        .filter(|(_, wait)| wait.node_id == node_id)
        .map(|(id, _)| id.clone())
        .collect();
    for id in ids {
        // Dropping the sender fails the waiting caller; no outcome is invented.
        inner.computer_waits.remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Host-side numbers this module does not own, named here because they are
    /// private to `crate::computer` and cannot be imported. If either moves, this test
    /// is where the arithmetic has to be re-checked.
    ///
    /// * `crate::computer::BLOCKING_DEADLINE` — the outer bound for one whole blocking
    ///   section, 14 s, and the same value as `COMPUTER_DEADLINE`.
    /// * `crate::computer::GATE_DEADLINE_MS` — how long the Host itself waits for the
    ///   device gate before it reports `computer_busy`, 7 s, and that wait happens
    ///   *inside* the outer section, before the provider is called at all.
    const HOST_OUTER_DEADLINE: Duration = Duration::from_secs(14);
    const HOST_GATE_WAIT: Duration = Duration::from_secs(7);

    /// The node-side requirement the Host coordinates against: one absolute local
    /// budget per request, measured from the moment the node starts handling it
    /// (admission wait, blocking queue, operation gate, the sidecar phase it needs and
    /// its cancellation/cleanup reserve, all inside this cap). Test-only, because the
    /// Host cannot enforce or verify a node's local budget — this test pins the numbers
    /// on the Host's side of the agreement, not a guarantee the node meets them.
    const NODE_REQUEST_BUDGET: Duration = Duration::from_secs(5);
    /// What the Host keeps for the reply to travel back and for one scheduling hop.
    const REPLY_MARGIN: Duration = Duration::from_secs(2);

    /// The Host's own budget arithmetic: its gate wait, the node's whole request and the
    /// reply margin together must fit inside the outer blocking section, otherwise the
    /// Host abandons the request while the node may still be working, the caller is told
    /// the outcome is unknown, and anything the node does afterwards lands unobserved.
    /// Whether the node really stays inside its budget is the node's contract, not
    /// something this crate can check.
    #[test]
    fn the_hosts_gate_node_budget_and_reply_margin_fit_the_outer_section() {
        assert_eq!(COMPUTER_DEADLINE, HOST_OUTER_DEADLINE);

        // Host gate wait + node's whole request + reply/scheduling margin <= the outer
        // section. A node budget of 12 s, or the virtual screen's old 30 s operation
        // budget, would not fit even with no margin at all.
        assert!(
            HOST_GATE_WAIT + NODE_REQUEST_BUDGET + REPLY_MARGIN <= HOST_OUTER_DEADLINE,
            "the Host's own numbers cannot accommodate the node budget it asks for"
        );
        // The Host's request deadline must at least cover the node budget plus the
        // margin, otherwise it gives up before the node's own deadline could fire.
        assert!(NODE_REQUEST_BUDGET + REPLY_MARGIN <= COMPUTER_DEADLINE);
        assert!(NODE_REQUEST_BUDGET < COMPUTER_DEADLINE);
        // The node's physical helper invocation is bounded at 5 s, so the same cap
        // covers it; that does not cover the node's input mutex queue, which is a
        // separate wait inside the node and is why this is a budget, not a proof.
        assert!(Duration::from_secs(5) <= NODE_REQUEST_BUDGET);
        assert!(Duration::from_secs(30) > HOST_OUTER_DEADLINE);
        assert!(Duration::from_secs(12) > HOST_OUTER_DEADLINE - HOST_GATE_WAIT);
    }

    /// The node routes' screen selector: omitted means the physical screen (the wire shape
    /// every existing client already sends), an explicit value is preserved, and an unknown
    /// value is refused by serde instead of being read as the physical screen.
    #[test]
    fn the_node_surface_selector_defaults_to_physical_and_refuses_unknown_values() {
        use loom_protocol::computer::ComputerSurfaceV1;

        let omitted: crate::computer::SurfaceQuery =
            serde_json::from_str("{}").expect("an empty selector is valid");
        assert_eq!(
            crate::computer::surface_of(&omitted),
            ComputerSurfaceV1::Physical
        );

        let physical: crate::computer::SurfaceQuery =
            serde_json::from_str(r#"{"surface":"physical"}"#).expect("physical is a value");
        assert_eq!(
            crate::computer::surface_of(&physical),
            ComputerSurfaceV1::Physical
        );

        let virtual_screen: crate::computer::SurfaceQuery =
            serde_json::from_str(r#"{"surface":"virtual"}"#).expect("virtual is a value");
        assert_eq!(
            crate::computer::surface_of(&virtual_screen),
            ComputerSurfaceV1::Virtual,
            "an explicit virtual target must survive the selector"
        );

        // Unknown spellings are refused, never silently downgraded to the physical screen.
        for raw in [r#"{"surface":"remote"}"#, r#"{"surface":"Physical"}"#] {
            assert!(
                serde_json::from_str::<crate::computer::SurfaceQuery>(raw).is_err(),
                "{raw}"
            );
        }
    }
}
