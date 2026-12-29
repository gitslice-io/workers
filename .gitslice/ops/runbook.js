// Worker script of the deployment runbooks in .gitslice/workflows/*.yaml.
//
// onEvent hands the run to the Cloud Build webhook trigger gs-ops-webhook
// along with the run's callback URL, and keeps the run open.
// The build POSTs JSON to that URL as it goes:
//   {"lines": ["..."], "details_url": "..."}   progress, shown in the run's
//                                              log; details_url links the run
//                                              to the build
//   {"outcome": "succeeded" | "failed", "lines": [...]}   the result
// so `gs wf run <id> --follow` shows the operation and fails when it fails.
// A build that never calls back ends the run at the workflow's timeout.
//
// The release workflow runs this on tag.created too: the build gets the tag
// (tag.name) and builds that release. A tag that is not a release version
// (vX.Y.Z) ends the run here, with nothing started.
//
// The trigger's URL is public; its key and secret are the Gitslice secret
// OPS_WEBHOOK_QUERY ("key=...&secret=..."). A secret may not supply a whole
// URL: the dispatcher's gate opens placeholders only where they cannot
// change the request's origin.
const WEBHOOK = "https://cloudbuild.googleapis.com/v1/projects/unified-surfer-486904-i6/triggers/gs-ops-webhook:webhook";
const RELEASE_TAG = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

export default {
  async onEvent(event, gs) {
    const tag = event.tag?.name ?? "";
    if (event.event === "tag.created" && !RELEASE_TAG.test(tag)) {
      console.log(`tag ${tag} is not a release version (vX.Y.Z); nothing to build`);
      return;
    }
    const workflowId = (event.workflow?.id ?? event.automation?.id ?? "").replace(/^.*\//, "");
    const res = await fetch(`${WEBHOOK}?${gs.secret("OPS_WEBHOOK_QUERY")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        event: "manual",
        workflow: { id: workflowId },
        automation: { id: workflowId },
        sender: { username: event.sender?.username },
        inputs: event.inputs ?? {},
        tag: { name: tag },
        callback: gs.callbackUrl(),
      }),
    });
    if (!res.ok) {
      throw new Error(`Cloud Build webhook answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    console.log("handed to Cloud Build (trigger gs-ops-webhook); waiting for the build to report");
    gs.waitForCallback();
  },

  async onCallback(request, gs) {
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response("expected JSON\n", { status: 400 });
    }
    for (const line of Array.isArray(body.lines) ? body.lines : []) {
      console.log(String(line));
    }
    if (typeof body.details_url === "string" && body.details_url) {
      try {
        await gs.setDetailsUrl(body.details_url);
      } catch (err) {
        console.warn(`could not link the run to ${body.details_url}: ${err.message}`);
      }
    }
    if (body.outcome === "succeeded") {
      gs.finish();
    } else if (body.outcome) {
      gs.fail(`the operation ${body.outcome}; see the log above`);
    }
    return new Response("ok\n");
  },
};
