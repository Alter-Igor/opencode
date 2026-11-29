import { expect, test } from "bun:test"
import { OpenApi } from "effect/http-api"
import { ClientApi } from "../src/client.js"

/**
 * The REST peers route must stay session-scoped. Peers are the acting session's
 * repo group PLUS sessions that touched the same files in-window, which a
 * location alone cannot compute. An earlier version of the HTTP handler carried
 * only a location and re-implemented a stale repo-only filter, so the REST and
 * tool surfaces disagreed on who counts as a peer.
 */
test("cowork.peers requires an acting sessionID query parameter", () => {
  const operation = OpenApi.fromApi(ClientApi).paths["/api/cowork/peers"]?.get
  const sessionID = (operation?.parameters ?? []).find((parameter) => parameter.name === "sessionID")

  expect(operation).toBeDefined()
  expect(sessionID?.in).toBe("query")
  expect(sessionID?.required).toBe(true)
})
