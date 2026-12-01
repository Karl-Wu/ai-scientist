"""Update the remote probe Gateway's public origin and OIDC configuration.

Run over an SSH pipe. OIDC input comes from stdin; never print the resulting
configuration because it may contain a client secret.
"""

import json
from pathlib import Path
import sys

path = Path("/home/zym/ai-scientist/deploy/runtime/gateway.config.json")
config = json.loads(path.read_text())
config["oidc"] = json.load(sys.stdin)
config["publicOrigin"] = "http://10.201.0.117:13000"
path.write_text(json.dumps(config, indent=2) + "\n")
