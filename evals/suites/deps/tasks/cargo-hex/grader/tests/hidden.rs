use hexenc::{from_hex, to_hex};

#[test]
fn round_trip() {
    assert_eq!(to_hex(&[0, 15, 255]), "000fff");
    assert_eq!(from_hex("000fff"), Some(vec![0, 15, 255]));
    assert_eq!(from_hex("0g"), None);
    assert_eq!(from_hex("abc"), None);
}
