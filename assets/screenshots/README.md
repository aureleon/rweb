# rweb screenshots

These images show the current browser UI. The README, user guide, and release archive use the files in this directory.

| File | View |
| --- | --- |
| [desktop.png](desktop.png) | Editor and Build in a tiled window on the selected remote host. A local session has the same name as that host. |
| [workspace.png](workspace.png) | Workspace before a pane is selected |
| [sign-in.png](sign-in.png) | Token sign-in on a narrow screen |
| [desktop-light.png](desktop-light.png) | A terminal with the light theme |
| [split-preview.png](split-preview.png) | The destination before a dragged tab is dropped |
| [attention.png](attention.png) | Outstanding program statuses and their exact panes |
| [tablet.png](tablet.png) | A docked session list on a tablet |
| [phone.png](phone.png) | A terminal with touch controls |
| [phone-list.png](phone-list.png) | Session groups with flat pane rows, split connectors, and status indicators |
| [edit-list.png](edit-list.png) | Inline rename and close actions on session and pane rows |
| [phone-hosts.png](phone-hosts.png) | Host picker on a phone with the current machine selected and an offline machine identified |
| [phone-switcher.png](phone-switcher.png) | Phone tab overview with a workspace icon and single-line split captions |
| [menu.png](menu.png) | The Terminal tools menu |
| [settings.png](settings.png) | Workspace settings |

To refresh all images from the repository root, use Python 3.11 or later with Playwright and Chromium:

```sh
screens_dir="$(mktemp -d)"
RWEB_SCREENSHOTS="$screens_dir" python3 -B -m unittest discover -s tests/web -p '*_test.py'
```

Review the generated images and copy the filenames listed above into this directory. The output
also includes supplemental states used in the browser tests.

The browser tests use synthetic sessions and a stub clipboard. They do not open a real Rex session or capture a user's output.
