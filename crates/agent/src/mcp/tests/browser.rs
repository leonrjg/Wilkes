use super::*;
use crate::browser::BrowserAction;
use serde_json::json;

fn fake_browser() -> Arc<FakeBrowser> {
    Arc::new(FakeBrowser {
        staging: std::env::temp_dir(),
        actions: Mutex::default(),
    })
}

fn mcp_driving(browser: Arc<FakeBrowser>) -> WilkesMcp {
    WilkesMcp::new(
        McpContext::Library(ExternalMcpContext::default()),
        PathBuf::new(),
        None,
    )
    .with_browser(Some(browser))
}

fn act_params(value: serde_json::Value) -> Result<BrowserActParams, serde_json::Error> {
    serde_json::from_value(value)
}

fn action(value: serde_json::Value) -> Result<BrowserAction, String> {
    act_params(value).unwrap().into_action()
}

#[test]
fn each_action_takes_what_it_names() {
    assert_eq!(
        action(json!({"action": "navigate", "url": "https://a.example/"})),
        Ok(BrowserAction::Navigate {
            url: "https://a.example/".to_string()
        })
    );
    assert_eq!(
        action(json!({"action": "click", "ref": "e4"})),
        Ok(BrowserAction::Click {
            element: "e4".to_string()
        })
    );
    assert_eq!(
        action(json!({"action": "type", "ref": "e2", "text": "graph theory", "submit": "true"})),
        Ok(BrowserAction::Type {
            element: "e2".to_string(),
            text: "graph theory".to_string(),
            submit: true,
        })
    );
    // An empty text clears the field.
    assert_eq!(
        action(json!({"action": "type", "ref": "e2", "text": ""})),
        Ok(BrowserAction::Type {
            element: "e2".to_string(),
            text: String::new(),
            submit: false,
        })
    );
    assert_eq!(
        action(json!({"action": "select", "ref": "e9", "option": "2024"})),
        Ok(BrowserAction::Select {
            element: "e9".to_string(),
            option: "2024".to_string()
        })
    );
    assert_eq!(
        action(json!({"action": "press_key", "key": "Escape"})),
        Ok(BrowserAction::PressKey {
            key: "Escape".to_string(),
            element: None
        })
    );
    assert_eq!(
        action(json!({"action": "scroll"})),
        Ok(BrowserAction::Scroll {
            element: None,
            down: true
        })
    );
    assert_eq!(
        action(json!({"action": "scroll", "direction": "up"})),
        Ok(BrowserAction::Scroll {
            element: None,
            down: false
        })
    );
    assert_eq!(
        action(json!({"action": "scroll", "ref": "e7"})),
        Ok(BrowserAction::Scroll {
            element: Some("e7".to_string()),
            down: true
        })
    );
    assert_eq!(action(json!({"action": "back"})), Ok(BrowserAction::Back));
    assert_eq!(
        action(json!({"action": "forward"})),
        Ok(BrowserAction::Forward)
    );
    assert_eq!(
        action(json!({"action": "reload"})),
        Ok(BrowserAction::Reload)
    );
}

#[test]
fn an_action_is_refused_what_it_does_not_take_or_lacks_what_it_needs() {
    assert_eq!(
        action(json!({"action": "click", "ref": "e1", "url": "https://a.example/"})),
        Err("click does not take url".to_string())
    );
    assert_eq!(
        action(json!({"action": "back", "ref": "e1", "text": "x"})),
        Err("back does not take ref, text".to_string())
    );
    assert_eq!(
        action(json!({"action": "click"})),
        Err("click needs ref".to_string())
    );
    assert_eq!(
        action(json!({"action": "navigate", "url": ""})),
        Err("navigate needs url".to_string())
    );
    assert_eq!(
        action(json!({"action": "type", "ref": "e1"})),
        Err("type needs text".to_string())
    );
    assert_eq!(
        action(json!({"action": "scroll", "ref": "e1", "direction": "down"})),
        Err("scroll takes ref or direction, not both".to_string())
    );
    // Not an action, or not a parameter of any.
    assert!(act_params(json!({"action": "hover", "ref": "e1"})).is_err());
    assert!(act_params(json!({"action": "click", "element": "e1"})).is_err());
    assert!(act_params(json!({"ref": "e1"})).is_err());
}

#[tokio::test]
async fn an_action_reaches_the_browser_and_says_where_it_left_it() {
    let browser = fake_browser();
    let mcp = mcp_driving(Arc::clone(&browser));
    let reply = mcp
        .browser_act(Parameters(
            act_params(json!({"action": "click", "ref": "e3"})).unwrap(),
        ))
        .await;
    let content = reply.structured_content.unwrap();
    assert_eq!(content["url"], "https://dl.example/next");
    assert_eq!(content["navigated"], true);
    assert!(content.get("download").is_none());
    assert_eq!(
        *browser.actions.lock().unwrap(),
        vec![BrowserAction::Click {
            element: "e3".to_string()
        }]
    );

    // A call the action refuses never reaches the browser.
    let reply = mcp
        .browser_act(Parameters(act_params(json!({"action": "click"})).unwrap()))
        .await;
    assert_eq!(reply.is_error, Some(true));
    assert_eq!(browser.actions.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn elements_are_listed_by_ref_up_to_the_limit_asked() {
    let mcp = mcp_driving(fake_browser());
    let reply = mcp
        .browser_elements(Parameters(BrowserElementsParams {
            query: None,
            max_elements: Some(2),
        }))
        .await;
    let content = reply.structured_content.unwrap();
    assert_eq!(content["total"], 3);
    assert_eq!(content["elements"].as_array().unwrap().len(), 2);
    assert_eq!(content["elements"][0]["ref"], "e1");
    assert_eq!(content["elements"][0]["href"], "https://dl.example/1");
    // Fields an element lacks are left out rather than sent empty.
    assert!(content["elements"][0].get("value").is_none());
    assert!(content["elements"][0].get("disabled").is_none());

    let reply = mcp
        .browser_elements(Parameters(BrowserElementsParams {
            query: Some("Link 2".to_string()),
            max_elements: None,
        }))
        .await;
    let content = reply.structured_content.unwrap();
    assert_eq!(content["total"], 1);
    assert_eq!(content["elements"][0]["ref"], "e2");
}

#[tokio::test]
async fn a_page_is_read_where_the_browser_left_it_when_no_url_is_given() {
    let mcp = mcp_driving(fake_browser());
    let reply = mcp
        .read_web_page(Parameters(ReadWebPageParams {
            url: None,
            max_chars: None,
        }))
        .await;
    let content = reply.structured_content.unwrap();
    assert_eq!(content["url"], "https://dl.example/shown");
}

#[tokio::test]
async fn a_screenshot_comes_back_as_a_png_image() {
    let mcp = mcp_driving(fake_browser());
    let reply = mcp.browser_screenshot().await;
    assert_ne!(reply.is_error, Some(true));
    let image = reply.content[0].as_image().expect("an image");
    assert_eq!(image.mime_type, "image/png");
    assert_eq!(
        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, &image.data).unwrap(),
        b"\x89PNG"
    );
}

#[tokio::test]
async fn driving_the_browser_says_so_where_there_is_no_browser() {
    let mcp = WilkesMcp::new(
        McpContext::Library(ExternalMcpContext::default()),
        PathBuf::new(),
        None,
    );
    let replies = [
        mcp.browser_elements(Parameters(BrowserElementsParams {
            query: None,
            max_elements: None,
        }))
        .await,
        mcp.browser_act(Parameters(act_params(json!({"action": "reload"})).unwrap()))
            .await,
        mcp.browser_screenshot().await,
    ];
    for reply in replies {
        assert!(
            format!("{reply:?}").contains(BROWSER_UNAVAILABLE),
            "{reply:?}"
        );
    }
}

#[test]
fn acting_in_the_browser_asks_the_user_and_looking_does_not() {
    assert!(!WILKES_MCP_TOOL_NAMES.contains(&"browser_act"));
    assert!(WILKES_MCP_TOOL_NAMES.contains(&"browser_elements"));
    assert!(WILKES_MCP_TOOL_NAMES.contains(&"browser_screenshot"));
}
