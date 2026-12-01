"""JalSetu's backend on the live server.

    python serve.py   -> http://127.0.0.1:5000 (HOST and PORT as for app.py)

`python app.py` uses Flask's development server, which is fine on your own computer but not made for real visitors.
This runs the same app with Waitress, a server built for that. deploy/ runs it as a service (jalsetu-backend).

Behind Caddy (deploy/Caddyfile), every request reaches this server from 127.0.0.1, and Caddy names the real visitor
in an X-Forwarded-For header. Waitress deletes that header by default ("untrusted proxy headers"), so every visitor
would look the same and the limits per internet address would stay off. Here it is left alone, and the app's own
setting JALSETU_PROXIES=1 decides which part of it to trust (backend/__init__.py). That is safe because this server
only listens on 127.0.0.1: nothing but Caddy, on the same machine, can reach it.
"""
import os

from waitress import serve

from app import app

if __name__ == "__main__":
    serve(app,
          host=os.environ.get("HOST", "127.0.0.1"),
          port=int(os.environ.get("PORT", 5000)),
          threads=8,
          clear_untrusted_proxy_headers=False)
