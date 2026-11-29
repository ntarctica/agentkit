use retrying::{delays, retry};

#[test]
fn backoff() {
    assert_eq!(delays(4, 10), vec![10, 20, 40]);
    let mut calls = 0;
    let r: Result<u32, &str> = retry(3, 0, || { calls += 1; if calls < 3 { Err("no") } else { Ok(7) } });
    assert_eq!(r, Ok(7));
    assert_eq!(calls, 3);
    let r: Result<u32, &str> = retry(2, 0, || Err("no"));
    assert_eq!(r, Err("no"));
}
