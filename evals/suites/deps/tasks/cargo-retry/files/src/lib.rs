pub fn delays(attempts: u32, base_delay_ms: u64) -> Vec<u64> {
    todo!()
}

pub fn retry<T, E>(attempts: u32, base_delay_ms: u64, mut f: impl FnMut() -> Result<T, E>) -> Result<T, E> {
    todo!()
}
