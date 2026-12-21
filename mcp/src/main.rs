mod board;

use board::{CreateArgs, ListArgs};
use rmcp::{
    ServiceExt,
    handler::server::wrapper::Parameters,
    model::{CallToolResult, ContentBlock},
    tool, tool_router,
    transport::stdio,
};
use serde_json::Value;

#[derive(Clone)]
struct RefBoard;

#[tool_router(server_handler)]
impl RefBoard {
    #[tool(
        name = "list_images",
        description = "List image filenames in the folder specified by the user. Results use paths relative to that folder and can be paginated. Use these paths to plan tags. This tool does not read image pixels.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn list_images(&self, Parameters(args): Parameters<ListArgs>) -> CallToolResult {
        run(move || board::list_images(args)).await
    }

    #[tool(
        name = "create_project",
        description = "Create a new RefBoard project from images in a user-specified folder. Apply exact file tags or keyword rules, group by tag and write a grid with headings. Use a new .refboard output path in the location requested by the user. The output references the original images. Existing files are never overwritten.",
        annotations(destructive_hint = false, open_world_hint = false)
    )]
    async fn create_project(&self, Parameters(args): Parameters<CreateArgs>) -> CallToolResult {
        run(move || board::create_project(args)).await
    }
}

async fn run(work: impl FnOnce() -> Result<Value, String> + Send + 'static) -> CallToolResult {
    match tokio::task::spawn_blocking(work).await {
        Ok(Ok(result)) => CallToolResult::structured(result),
        Ok(Err(message)) => CallToolResult::error(vec![ContentBlock::text(message)]),
        Err(error) => {
            CallToolResult::error(vec![ContentBlock::text(format!("任务未完成：{error}"))])
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args_os().nth(1).is_some() {
        eprintln!("RefBoard MCP {} · stdio", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    RefBoard.serve(stdio()).await?.waiting().await?;
    Ok(())
}
