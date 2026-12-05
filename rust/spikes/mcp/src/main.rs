use std::{env, error::Error, time::Duration};

use reqwest::Client;
use rmcp::{
    ErrorData as McpError, ServerHandler, ServiceExt,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{CallToolResult, ContentBlock, Implementation, ServerCapabilities, ServerConfig},
    tool, tool_handler, tool_router,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::Arc;

#[derive(Clone)]
struct Proxy {
    client: Client,
    endpoint: String,
    token: String,
    tools: ToolRouter<Proxy>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
struct SendMessageArgs {
    to_agent_id: String,
    text: String,
    #[serde(default = "default_true")]
    expects_reply: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    approved_ask_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop: Option<bool>,
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
struct ListIssuesArgs {
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    assignee: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    query: Option<String>,
}

#[tool_handler(router = self.tools)]
impl ServerHandler for Proxy {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("podcode-mcp-spike", "0.1.0"))
            .with_instructions("PodCode Rust MCP spike: tools proxy to the running PodCode server.")
    }
}

#[tool_router]
impl Proxy {
    async fn forward(&self, tool: &str, args: Value) -> Result<CallToolResult, McpError> {
        let response = self
            .client
            .post(&self.endpoint)
            .bearer_auth(&self.token)
            .json(&serde_json::json!({ "tool": tool, "args": args }))
            .send()
            .await
            .map_err(|e| McpError::internal_error(format!("PodCode request failed: {e}"), None));
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                return Ok(CallToolResult::error(vec![ContentBlock::text(
                    error.to_string(),
                )]));
            }
        };
        let status = response.status();
        let body_text = match response.text().await {
            Ok(text) => text,
            Err(error) => {
                return Ok(CallToolResult::error(vec![ContentBlock::text(format!(
                    "PodCode returned invalid JSON: {error}"
                ))]));
            }
        };
        let body: Value = match serde_json::from_str(&body_text) {
            Ok(body) => body,
            Err(error) => {
                return Ok(CallToolResult::error(vec![ContentBlock::text(format!(
                    "PodCode returned invalid JSON: {error}"
                ))]));
            }
        };
        if !status.is_success() {
            let message = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("PodCode request failed");
            return Ok(CallToolResult::error(vec![ContentBlock::text(
                message.to_owned(),
            )]));
        }
        if let Some(error) = body.get("error").and_then(Value::as_str) {
            return Ok(CallToolResult::error(vec![ContentBlock::text(
                error.to_owned(),
            )]));
        }
        if let Some(mail) = body.get("podcodeMidTurnMail").and_then(Value::as_str) {
            let result = &body["result"];
            return Ok(CallToolResult::success(vec![
                ContentBlock::text(serde_json::to_string(result).unwrap_or_else(|_| "null".into())),
                ContentBlock::text(mail.to_owned()),
            ]));
        }
        Ok(CallToolResult::success(vec![ContentBlock::text(
            serde_json::to_string(&body).unwrap_or_else(|_| "null".into()),
        )]))
    }

    #[tool(
        annotations(read_only_hint = true),
        description = "See teammates: ids, names, engines, roles, projects, branches, status, current task and queue counts, and usage: their engine's highest usage-window percent, atLimit and when it resets (or why unknown). Prefer teammates whose engine has room; atLimit means a turn would fail now. Only start new messages to agents with canMessage=true; use reply or report_result to answer requests you received."
    )]
    async fn list_agents(&self) -> Result<CallToolResult, McpError> {
        self.forward("list_agents", Value::Object(Map::new())).await
    }

    #[tool(
        description = "Send a teammate a request or information. Returns a receipt immediately; the reply arrives as a later turn. Include relevant files, branch and file ownership. Do not poll or send acknowledgements. Mail from the SuperAgent or a lead reaches a working agent in its next tool result; stop: true (the SuperAgent and the recipient's lead only) also ends its running turn, and this message runs next. The same text to the same agent within a minute goes once, and a newer message about the same issue keys replaces yours still queued for that agent, so put everything it needs in the newer one."
    )]
    async fn send_message(
        &self,
        Parameters(args): Parameters<SendMessageArgs>,
    ) -> Result<CallToolResult, McpError> {
        let mut value = serde_json::to_value(args).unwrap_or(Value::Null);
        if let Some(obj) = value.as_object_mut() {
            obj.retain(|_, v| !v.is_null());
        }
        self.forward("send_message", value).await
    }

    #[tool(
        description = "The issues backlog, in order: each issue's id, key (ACH-25), title, text, project, status (needs_you, in_review, in_progress, waiting, todo, backlog, done, canceled), priority (urgent, high, normal, low, none), due date, labels, assignee, claim, parent, relations and delegation. Filter by status, priority, assignee (\"user\", \"none\" or an agent), project (ALL for none), label, due (overdue, today, this_week, none), parent or query words. Agents claim ready issues themselves (claim_issue); you monitor: watch for claims that stall, reviews nobody picks up, failed reviews and blocked items, and give an issue to an agent yourself only for a stall, an urgent item or the user's own ask. Needs you is what waits on the user: batch it into a status line, don't ask one by one; only an ask-first step or a look OK goes through ask_user (ALL-D15)."
    )]
    async fn list_issues(
        &self,
        Parameters(args): Parameters<ListIssuesArgs>,
    ) -> Result<CallToolResult, McpError> {
        let mut value = serde_json::to_value(args).unwrap_or(Value::Null);
        if let Some(obj) = value.as_object_mut() {
            obj.retain(|_, v| !v.is_null());
        }
        self.forward("list_issues", value).await
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let endpoint = env::var("PODCODE_TOOLS_URL")?;
    let token = env::var("PODCODE_TOKEN")?;
    let executive = env::var("PODCODE_EXECUTIVE").ok().as_deref() == Some("1");
    let mut tools = Proxy::tool_router();
    if !executive {
        tools.remove_route("list_issues");
    }
    let client = Client::builder().timeout(Duration::from_secs(10)).build()?;
    let mut tools = Proxy::tool_router();
    if let Some(route) = tools.map.get_mut("list_agents") {
        route.attr.input_schema = Arc::new(rmcp::model::object(serde_json::json!({
            "$schema":"http://json-schema.org/draft-07/schema#", "type":"object", "properties":{}
        })));
        route.attr.annotations = Some(rmcp::model::ToolAnnotations::from_raw(
            None,
            Some(true),
            None,
            None,
            None,
        ));
    }
    if let Some(route) = tools.map.get_mut("send_message") {
        route.attr.input_schema = Arc::new(rmcp::model::object(serde_json::json!({
            "$schema":"http://json-schema.org/draft-07/schema#", "type":"object",
            "properties":{
                "to_agent_id":{"type":"string","minLength":1},
                "text":{"type":"string","minLength":1,"maxLength":10000},
                "expects_reply":{"type":"boolean","default":true},
                "approved_ask_id":{"type":"string","minLength":1,"maxLength":100},
                "stop":{"type":"boolean"}
            },"required":["to_agent_id","text"]
        })));
    }
    if let Some(route) = tools.map.get_mut("list_issues") {
        route.attr.input_schema = Arc::new(rmcp::model::object(serde_json::json!({
            "$schema":"http://json-schema.org/draft-07/schema#", "type":"object",
            "properties":{
                "status":{"type":"array","maxItems":10,"items":{"type":"string","enum":["needs_you","in_review","in_progress","waiting","todo","backlog","done","canceled","queued","blocked"]}},
                "priority":{"type":"array","maxItems":5,"items":{"type":"string","enum":["urgent","high","normal","low","none"]}},
                "assignee":{"type":"string","minLength":1,"maxLength":100},
                "project":{"type":"string","minLength":1,"maxLength":200},
                "label":{"type":"string","minLength":1,"maxLength":30},
                "due":{"type":"string","enum":["overdue","today","this_week","none"]},
                "parent":{"type":"string","minLength":1,"maxLength":40},
                "query":{"type":"string","minLength":1,"maxLength":200}
            }
        })));
        route.attr.annotations = Some(rmcp::model::ToolAnnotations::from_raw(
            None,
            Some(true),
            None,
            None,
            None,
        ));
    }
    if env::var("PODCODE_EXECUTIVE").ok().as_deref() != Some("1") {
        tools.remove_route("list_issues");
    }
    let service = Proxy {
        client,
        endpoint,
        token,
        tools,
    };
    let transport = (tokio::io::stdin(), tokio::io::stdout());
    service.serve(transport).await?.waiting().await?;
    Ok(())
}
