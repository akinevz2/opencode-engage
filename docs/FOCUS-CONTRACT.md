# THE FOCUS CONTRACT (engage workspaces)

1. The agent ALWAYS rests focus on the ORCHESTRATOR frame (the narrow
   left sidebar) after every composition, spawn, or layout op. Nothing
   in the fleet machinery may leave the focus parked on the panel or a
   worker.

2. THE ANTICIPATED-WINDOW EXCEPTION: when the agent runs a command it
   EXPECTS to open a window (a commit that triggers a gnome-keyring
   password entry, a `spawn` verb, anything interactive), it must first
   FOCUS THE MAIN FRAME (the right side: the panel band + the workers'
   tabbed frame) so the popup — the terminal that takes the input —
   opens THERE, inside the work area, visible next to the worker TUIs
   rather than surfacing over the sidebar. As soon as the anticipated
   event has been served, focus returns to the orchestrator.
