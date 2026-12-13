// The Firefox preview only opens the sidebar. It has no access to tabs.
browser.action.onClicked.addListener(() => browser.sidebarAction.open());
