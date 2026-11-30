//! The listener: one request line in, one response line out, per connection (`cli/PROTOCOL.md`, *Framing*).

use super::handlers::{self, ApiError, Ctx};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

/// The longest request line, without its `\n`.
const MAX_LINE: u64 = 1024 * 1024;
/// How long a client has to send its line.
const READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Accept connections until the runtime ends; each one is served in its own task.
pub(crate) async fn serve(listener: TcpListener, ctx: Arc<Ctx>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                tokio::spawn(connection(stream, ctx.clone()));
            }
            Err(e) => {
                // (a client that reset the connection before it was accepted, or no handles left: try again shortly)
                eprintln!("agent api: accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// The request line without its line break; `None` when there is no complete line within [`MAX_LINE`].
async fn read_line(stream: &mut TcpStream) -> std::io::Result<Option<Vec<u8>>> {
    let mut reader = BufReader::new(stream.take(MAX_LINE + 1));
    let mut buf = Vec::new();
    reader.read_until(b'\n', &mut buf).await?;
    if buf.last() != Some(&b'\n') {
        return Ok(None);
    }
    buf.pop();
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    Ok(Some(buf))
}

async fn connection(mut stream: TcpStream, ctx: Arc<Ctx>) {
    let response = match tokio::time::timeout(READ_TIMEOUT, read_line(&mut stream)).await {
        Ok(Ok(Some(line))) => match serde_json::from_slice::<Value>(&line) {
            // in a task of its own: a bug in a method is answered with `internal` instead of a closed connection
            Ok(request) => {
                let c = ctx.clone();
                tokio::spawn(async move { handlers::handle(&c, request).await })
                    .await
                    .unwrap_or_else(|e| ApiError::new("internal", trf!("内部错误：{e}", "Internal error: {e}")).to_json())
            }
            Err(_) => ApiError::bad_request(tr!("请求不是一行 JSON。", "The request is not one line of JSON.")).to_json(),
        },
        Ok(Ok(None)) => ApiError::bad_request(tr!("请求必须是一行以换行结束、不超过 1 MiB 的 JSON。", "The request must be one line of JSON, ended by a newline, of at most 1 MiB.")).to_json(),
        // the client is gone
        Ok(Err(_)) => return,
        Err(_) => ApiError::bad_request(tr!("10 秒内没有收到请求行。", "No request line arrived within 10 seconds.")).to_json(),
    };
    let mut text = response.to_string();
    text.push('\n');
    let _ = stream.write_all(text.as_bytes()).await;
    let _ = stream.shutdown().await;
}
