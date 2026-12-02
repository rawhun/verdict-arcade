#!/bin/zsh
# Start the court from Finder, including when this folder has been moved.
cd -- "${0:A:h}" || exit 1
if /usr/bin/curl -fsS --max-time 1 http://localhost:8765/api/status 2>/dev/null |
    /usr/bin/python3 -c 'import json, sys; assert "assignments" in json.load(sys.stdin)' 2>/dev/null
then
    /usr/bin/open http://localhost:8765/
else
    exec /usr/bin/env python3 -B server.py --open
fi
