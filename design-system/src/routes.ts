import { type ComponentType, lazy } from "react";

interface Route {
  path: string;
  title: string;
  group?: string;
  component: React.LazyExoticComponent<ComponentType>;
}

export const routes: Route[] = [
  {
    path: "/components/ai-settings-section",
    title: "AI Settings Section",
    group: "Components",
    component: lazy(() => import("./pages/components/ai-settings-section.mdx")),
  },
  {
    path: "/components/ai-request-panel",
    title: "AI Request Panel",
    group: "Components",
    component: lazy(() => import("./pages/components/ai-request-panel.mdx")),
  },
  {
    path: "/components/sync-settings-section",
    title: "Sync Settings Section",
    group: "Components",
    component: lazy(() => import("./pages/components/sync-settings-section.mdx")),
  },
  {
    path: "/components/sync-issue-list",
    title: "Sync Issue List",
    group: "Components",
    component: lazy(() => import("./pages/components/sync-issue-list.mdx")),
  },
  // Overview
  { path: "/", title: "Overview", component: lazy(() => import("./pages/index.mdx")) },

  // Guides
  {
    path: "/component-guide",
    title: "Component Guide",
    group: "Guides",
    component: lazy(() => import("./pages/component-guide.mdx")),
  },

  // Foundations
  {
    path: "/colors",
    title: "Colors",
    group: "Foundations",
    component: lazy(() => import("./pages/colors.mdx")),
  },
  {
    path: "/typography",
    title: "Typography",
    group: "Foundations",
    component: lazy(() => import("./pages/typography.mdx")),
  },
  {
    path: "/spacing",
    title: "Spacing",
    group: "Foundations",
    component: lazy(() => import("./pages/spacing.mdx")),
  },
  {
    path: "/borders-radius",
    title: "Geometry & Borders",
    group: "Foundations",
    component: lazy(() => import("./pages/borders-radius.mdx")),
  },
  {
    path: "/shadows-effects",
    title: "Shadows & Depth",
    group: "Foundations",
    component: lazy(() => import("./pages/shadows-effects.mdx")),
  },
  {
    path: "/motion",
    title: "Motion & Animation",
    group: "Foundations",
    component: lazy(() => import("./pages/motion.mdx")),
  },
  {
    path: "/icons",
    title: "Icons",
    group: "Foundations",
    component: lazy(() => import("./pages/icons.mdx")),
  },

  // Behavior
  {
    path: "/interaction",
    title: "Interaction Feedback",
    group: "Behavior",
    component: lazy(() => import("./pages/interaction.mdx")),
  },
  {
    path: "/accessibility",
    title: "Accessibility",
    group: "Behavior",
    component: lazy(() => import("./pages/accessibility.mdx")),
  },
  {
    path: "/layout",
    title: "Layout Composition",
    group: "Behavior",
    component: lazy(() => import("./pages/layout.mdx")),
  },

  // Components
  {
    path: "/components/buttons",
    title: "Buttons",
    group: "Components",
    component: lazy(() => import("./pages/components/buttons.mdx")),
  },
  {
    path: "/components/tabs",
    title: "Tabs",
    group: "Components",
    component: lazy(() => import("./pages/components/tabs.mdx")),
  },
  {
    path: "/components/sidebar",
    title: "Sidebar",
    group: "Components",
    component: lazy(() => import("./pages/components/sidebar.mdx")),
  },
  {
    path: "/components/address-bar",
    title: "Address Bar",
    group: "Components",
    component: lazy(() => import("./pages/components/address-bar.mdx")),
  },
  {
    path: "/components/zoom-indicator",
    title: "Zoom Indicator",
    group: "Components",
    component: lazy(() => import("./pages/components/zoom-indicator.mdx")),
  },
  {
    path: "/components/context-menu",
    title: "Context Menu",
    group: "Components",
    component: lazy(() => import("./pages/components/context-menu.mdx")),
  },
  {
    path: "/components/tooltips",
    title: "Tooltips",
    group: "Components",
    component: lazy(() => import("./pages/components/tooltips.mdx")),
  },
  {
    path: "/components/command-palette",
    title: "Command Palette",
    group: "Components",
    component: lazy(() => import("./pages/components/command-palette.mdx")),
  },
  {
    path: "/components/downloads",
    title: "Downloads",
    group: "Components",
    component: lazy(() => import("./pages/components/downloads.mdx")),
  },
  {
    path: "/components/pinned-tabs",
    title: "Pinned Tabs",
    group: "Components",
    component: lazy(() => import("./pages/components/pinned-tabs.mdx")),
  },
  {
    path: "/components/workspace-switcher",
    title: "Workspace Switcher",
    group: "Components",
    component: lazy(() => import("./pages/components/workspace-switcher.mdx")),
  },
  {
    path: "/components/web-content-host",
    title: "Web Content Host",
    group: "Components",
    component: lazy(() => import("./pages/components/web-content-host.mdx")),
  },
  {
    path: "/components/settings-page",
    title: "Settings Page",
    group: "Components",
    component: lazy(() => import("./pages/components/settings-page.mdx")),
  },
  {
    path: "/components/domain-scripts-section",
    title: "Domain Scripts Section",
    group: "Components",
    component: lazy(() => import("./pages/components/domain-scripts-section.mdx")),
  },
  {
    path: "/components/domain-script-card",
    title: "Domain Script Card",
    group: "Components",
    component: lazy(() => import("./pages/components/domain-script-card.mdx")),
  },
  {
    path: "/components/domain-script-editor",
    title: "Domain Script Editor",
    group: "Components",
    component: lazy(() => import("./pages/components/domain-script-editor.mdx")),
  },
  {
    path: "/components/tab-customization",
    title: "Tab Customization",
    group: "Components",
    component: lazy(() => import("./pages/components/tab-customization.mdx")),
  },
  {
    path: "/components/local-web-app",
    title: "Local Web App",
    group: "Components",
    component: lazy(() => import("./pages/components/local-web-app.mdx")),
  },
  {
    path: "/components/terminal-panel",
    title: "Terminal Panel",
    group: "Components",
    component: lazy(() => import("./pages/components/terminal-panel.mdx")),
  },
  {
    path: "/components/app-update",
    title: "App Update",
    group: "Components",
    component: lazy(() => import("./pages/components/app-update.mdx")),
  },
  {
    path: "/components/sub-tab-overlay",
    title: "Sub-Tab Overlay",
    group: "Components",
    component: lazy(() => import("./pages/components/sub-tab-overlay.mdx")),
  },
  {
    path: "/components/permission-prompt",
    title: "Permission Prompt",
    group: "Components",
    component: lazy(() => import("./pages/components/permission-prompt.mdx")),
  },
  {
    path: "/components/pdf-viewer",
    title: "PDF Viewer",
    group: "Components",
    component: lazy(() => import("./pages/components/pdf-viewer.mdx")),
  },
  {
    path: "/components/extensions-page",
    title: "Extensions Page",
    group: "Components",
    component: lazy(() => import("./pages/components/extensions-page.mdx")),
  },
  {
    path: "/components/extension-toolbar",
    title: "Extension Toolbar",
    group: "Components",
    component: lazy(() => import("./pages/components/extension-toolbar.mdx")),
  },
  {
    path: "/components/extension-card-header",
    title: "Extension Card Header",
    group: "Components",
    component: lazy(() => import("./pages/components/extension-card-header.mdx")),
  },
  {
    path: "/components/supported-extension-card",
    title: "Supported Extension Card",
    group: "Components",
    component: lazy(() => import("./pages/components/supported-extension-card.mdx")),
  },
  {
    path: "/components/installed-extension-card",
    title: "Installed Extension Card",
    group: "Components",
    component: lazy(() => import("./pages/components/installed-extension-card.mdx")),
  },
  {
    path: "/components/global-permissions",
    title: "Global Permissions",
    group: "Components",
    component: lazy(() => import("./pages/components/global-permissions.mdx")),
  },
  {
    path: "/components/global-permission-add-form",
    title: "Global Permission Add Form",
    group: "Components",
    component: lazy(() => import("./pages/components/global-permission-add-form.mdx")),
  },
  {
    path: "/components/global-permission-row",
    title: "Global Permission Row",
    group: "Components",
    component: lazy(() => import("./pages/components/global-permission-row.mdx")),
  },
  {
    path: "/components/permission-sync-controls",
    title: "Permission Sync Controls",
    group: "Components",
    component: lazy(() => import("./pages/components/permission-sync-controls.mdx")),
  },
  {
    path: "/components/permission-sync-switch",
    title: "Permission Sync Switch",
    group: "Components",
    component: lazy(() => import("./pages/components/permission-sync-switch.mdx")),
  },
  {
    path: "/components/domain-permission-sync-control",
    title: "Domain Permission Sync Control",
    group: "Components",
    component: lazy(() => import("./pages/components/domain-permission-sync-control.mdx")),
  },
  {
    path: "/components/extension-permissions",
    title: "Extension Permissions",
    group: "Components",
    component: lazy(() => import("./pages/components/extension-permissions.mdx")),
  },
  {
    path: "/components/extension-icon",
    title: "Extension Icon",
    group: "Components",
    component: lazy(() => import("./pages/components/extension-icon.mdx")),
  },
  {
    path: "/components/extension-enabled-toggle",
    title: "Extension Enabled Toggle",
    group: "Components",
    component: lazy(() => import("./pages/components/extension-enabled-toggle.mdx")),
  },
  {
    path: "/components/pip-player",
    title: "PiP Player",
    group: "Components",
    component: lazy(() => import("./pages/components/pip-player.mdx")),
  },
];
