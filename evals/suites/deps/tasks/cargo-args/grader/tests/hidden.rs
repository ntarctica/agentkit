use kvargs::parse_args;

#[test]
fn flags() {
    let m = parse_args(&["prog", "--name=svc", "--verbose", "x", "--port=8080"]);
    assert_eq!(m.get("name").map(String::as_str), Some("svc"));
    assert_eq!(m.get("verbose").map(String::as_str), Some("true"));
    assert_eq!(m.get("port").map(String::as_str), Some("8080"));
    assert_eq!(m.len(), 3);
}
