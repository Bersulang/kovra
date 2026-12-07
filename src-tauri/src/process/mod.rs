//! What surrounds the terminals of the services: the job object that ends everything with Kovra, the process table,
//! shell integration events, plain text from terminal output, the log buffer and port probing.

pub mod conns;
pub mod encoding;
pub mod job;
pub mod logbuf;
pub mod osc;
pub mod procs;
pub mod ready;
pub mod scan;
pub mod stats;
pub mod text;

/// On Windows `cmd` treats `/` as a switch character, so `./mvnw` must become `.\mvnw`.
/// Only the first token is touched.
pub fn normalize_cmd(cmd: &str, windows: bool) -> String {
    let cmd = cmd.trim();
    if windows && (cmd.starts_with("./") || cmd.starts_with("../")) {
        let end = cmd.find(char::is_whitespace).unwrap_or(cmd.len());
        let (first, rest) = cmd.split_at(end);
        return format!("{}{}", first.replace('/', "\\"), rest);
    }
    cmd.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_leading_dot_slash_on_windows_only() {
        assert_eq!(normalize_cmd("./mvnw spring-boot:run", true), ".\\mvnw spring-boot:run");
        assert_eq!(normalize_cmd("../tools/run.cmd a/b", true), "..\\tools\\run.cmd a/b");
        assert_eq!(normalize_cmd("./mvnw spring-boot:run", false), "./mvnw spring-boot:run");
        assert_eq!(normalize_cmd("npm run dev -- --port 1", true), "npm run dev -- --port 1");
        assert_eq!(normalize_cmd("  ./x  ", true), ".\\x");
    }
}
