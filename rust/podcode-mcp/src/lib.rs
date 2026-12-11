use std::{borrow::Cow, env, error::Error, sync::Arc, time::Duration};

use reqwest::Client;
use rmcp::{
    handler::server::{
        router::tool::{ToolRoute, ToolRouter},
        tool::ToolCallContext,
    },
    model::{
        CallToolResult, ContentBlock, Implementation, ServerCapabilities, ServerConfig, Tool,
        ToolAnnotations,
    },
    ServerHandler, ServiceExt,
};
use serde_json::Value;

const TOOLS_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/tools.json"));
const MAIL_KEY: &str = "podcodeMidTurnMail";

#[derive(Clone)]
struct Proxy {
    client: Client,
    endpoint: String,
    token: String,
    router: ToolRouter<Proxy>,
}

impl Proxy {
    async fn forward(&self, name: &str, args: Value) -> CallToolResult {
        let manifest: Value = serde_json::from_str(TOOLS_JSON).unwrap_or(Value::Null);
        let schema = manifest["tools"]
            .as_array()
            .and_then(|items| items.iter().find(|item| item["name"] == name))
            .map(|item| &item["inputSchema"]);
        let args = if let Some(schema) = schema {
            normalize_args(args, schema)
        } else {
            args
        };
        let timeout = timeout_for(name);
        let response = self
            .client
            .post(&self.endpoint)
            .timeout(timeout)
            .bearer_auth(&self.token)
            .json(&serde_json::json!({"tool":name,"args":args}))
            .send()
            .await;
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                return CallToolResult::error(vec![ContentBlock::text(error.to_string())])
            }
        };
        let status = response.status();
        let text = match response.text().await {
            Ok(text) => text,
            Err(error) => {
                return CallToolResult::error(vec![ContentBlock::text(format!(
                    "PodCode returned invalid JSON: {error}"
                ))])
            }
        };
        let body: Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(error) => {
                return CallToolResult::error(vec![ContentBlock::text(format!(
                    "PodCode returned invalid JSON: {error}"
                ))])
            }
        };
        if !status.is_success() || body.get("error").is_some() {
            return CallToolResult::error(vec![ContentBlock::text(
                body.get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("PodCode request failed")
                    .to_owned(),
            )]);
        }
        if let Some(mail) = body.get(MAIL_KEY).and_then(Value::as_str) {
            let result = body.get("result").cloned().unwrap_or(Value::Null);
            return CallToolResult::success(vec![
                ContentBlock::text(
                    serde_json::to_string(&result).unwrap_or_else(|_| "null".into()),
                ),
                ContentBlock::text(mail.to_owned()),
            ]);
        }
        CallToolResult::success(vec![ContentBlock::text(
            serde_json::to_string(&body).unwrap_or_else(|_| "null".into()),
        )])
    }
}

fn normalize_args(value: Value, schema: &Value) -> Value {
    match (value, schema.get("type").and_then(Value::as_str)) {
        (Value::Object(mut object), Some("object")) => {
            let properties = schema.get("properties").and_then(Value::as_object);
            if let Some(properties) = properties {
                object.retain(|key, _| properties.contains_key(key));
                for (key, property) in properties {
                    if !object.contains_key(key) {
                        if let Some(default) = property.get("default") {
                            object.insert(key.clone(), default.clone());
                        }
                    } else if let Some(current) = object.get(key).cloned() {
                        object.insert(key.clone(), normalize_args(current, property));
                    }
                }
            }
            Value::Object(object)
        }
        (Value::Array(values), Some("array")) => Value::Array(
            values
                .into_iter()
                .map(|value| normalize_args(value, &schema["items"]))
                .collect(),
        ),
        (value, _) => value,
    }
}

pub fn timeout_for(tool: &str) -> Duration {
    match tool {
        "run_check" => Duration::from_secs(330),
        "browser_open" | "browser_list" | "browser_close" | "browser_snapshot"
        | "browser_screenshot" | "browser_console" | "browser_click" | "browser_type"
        | "browser_press" | "browser_eval" | "gh_prs" | "gh_pr" | "gh_runs" | "gh_run"
        | "gh_issues" | "app_screenshot" | "create_agent" => Duration::from_secs(50),
        _ => Duration::from_secs(10),
    }
}

fn tools(executive: bool, eyes: bool) -> Result<ToolRouter<Proxy>, Box<dyn Error>> {
    let manifest: Value = serde_json::from_str(TOOLS_JSON)?;
    let mut router = ToolRouter::new();
    for tool in manifest["tools"]
        .as_array()
        .ok_or("invalid tools manifest")?
    {
        let name = tool["name"].as_str().ok_or("tool missing name")?;
        let variants = &tool["variants"];
        let registered_for_client = if executive && eyes {
            variants["executiveEyes"].as_bool().unwrap_or(false)
        } else if executive {
            variants["executive"].as_bool().unwrap_or(false)
        } else if eyes {
            variants["eyes"].as_bool().unwrap_or(false)
        } else {
            variants["ordinary"].as_bool().unwrap_or(false)
        };
        if !registered_for_client {
            continue;
        }
        let mut attrs = Tool::new_with_raw(
            Cow::Owned(name.to_owned()),
            tool["description"]
                .as_str()
                .map(|s| Cow::Owned(s.to_owned())),
            Arc::new(rmcp::model::object(tool["inputSchema"].clone())),
        );
        attrs.annotations = tool
            .get("annotations")
            .filter(|v| !v.is_null())
            .map(|v| serde_json::from_value::<ToolAnnotations>(v.clone()))
            .transpose()?;
        let tool_name = name.to_owned();
        let route = ToolRoute::new_dyn(attrs, move |context: ToolCallContext<'_, Proxy>| {
            let proxy = context.service.clone();
            let name = tool_name.clone();
            let args = Value::Object(context.arguments.unwrap_or_default());
            Box::pin(async move { Ok(proxy.forward(&name, args).await.into()) })
        });
        router.add_route(route);
    }
    Ok(router)
}

#[rmcp::tool_handler(router = self.router)]
impl ServerHandler for Proxy {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(
            Implementation::new("podcode-mcp", env!("CARGO_PKG_VERSION")),
        )
    }
}

pub fn run() -> Result<(), Box<dyn Error>> {
    let endpoint = env::var("PODCODE_TOOLS_URL")?;
    let token = env::var("PODCODE_TOKEN")?;
    let executive = env::var("PODCODE_EXECUTIVE").ok().as_deref() == Some("1");
    let eyes = env::var("PODCODE_EYES").ok().as_deref() == Some("1");
    let client = Client::builder().timeout(Duration::from_secs(10)).build()?;
    let mut proxy = Proxy {
        client,
        endpoint,
        token,
        router: ToolRouter::new(),
    };
    proxy.router = tools(executive, eyes)?;
    let server = proxy;
    let transport = (tokio::io::stdin(), tokio::io::stdout());
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async move {
            server.serve(transport).await?.waiting().await?;
            Ok::<(), Box<dyn Error>>(())
        })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{normalize_args, timeout_for};
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn client_timeouts_match_the_ts_mcp_client() {
        assert_eq!(timeout_for("list_agents"), Duration::from_secs(10));
        assert_eq!(timeout_for("browser_open"), Duration::from_secs(50));
        assert_eq!(timeout_for("gh_runs"), Duration::from_secs(50));
        assert_eq!(timeout_for("create_agent"), Duration::from_secs(50));
        assert_eq!(timeout_for("run_check"), Duration::from_secs(330));
    }

    #[test]
    fn ts_schema_defaults_and_strips_unknown_fields() {
        let schema = json!({"type":"object","properties":{"enabled":{"type":"boolean","default":true},"nested":{"type":"object","properties":{"count":{"type":"integer","default":2}}}}});
        assert_eq!(
            normalize_args(json!({"nested":{"extra":1},"ignored":true}), &schema),
            json!({"enabled":true,"nested":{"count":2}})
        );
    }
}
