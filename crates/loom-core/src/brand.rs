//! The single product identity this build serves.
//!
//! There is deliberately no legacy-name list and no "prefer an existing legacy
//! path" helper: a path is either LOOM's own or it is refused by database
//! admission. A caller that needs a pre-existing location must pass it
//! explicitly; guessing a retired brand's directory would silently reopen data
//! this build never creates.

pub const PRODUCT_NAME: &str = "LOOM";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn product_identity_is_loom_only() {
        assert_eq!(PRODUCT_NAME, "LOOM");
    }
}
