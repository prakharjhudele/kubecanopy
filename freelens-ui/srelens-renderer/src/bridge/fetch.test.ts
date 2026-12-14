import { describe, expect, it } from "vitest";
import { parseKubeProxyUrl, parsePodLogPath } from "./fetch";

describe("parseKubeProxyUrl", () => {
  it("recognises cluster kube-api origins", () => {
    const target = parseKubeProxyUrl(
      new URL("https://ctx0123456789abcdef.renderer.freelens.app/api-kube/api/v1/namespaces/default/pods?watch=true"),
    );

    expect(target).toEqual({
      clusterId: "ctx0123456789abcdef",
      apiPath: "/api/v1/namespaces/default/pods?watch=true",
    });
  });

  it("ignores the root frame origin and other proxy routes", () => {
    expect(parseKubeProxyUrl(new URL("https://renderer.freelens.app/api-kube/api/v1/pods"))).toBeUndefined();
    expect(
      parseKubeProxyUrl(new URL("https://ctx0123456789abcdef.renderer.freelens.app/api/metrics?start=1")),
    ).toBeUndefined();
    expect(parseKubeProxyUrl(new URL("https://example.com/api-kube/api/v1/pods"))).toBeUndefined();
  });
});

describe("parsePodLogPath", () => {
  it("extracts namespace and pod from a pod log path", () => {
    expect(parsePodLogPath("/api/v1/namespaces/default/pods/web-7d9c/log")).toEqual({
      namespace: "default",
      pod: "web-7d9c",
    });
  });

  it("ignores other paths", () => {
    expect(parsePodLogPath("/api/v1/namespaces/default/pods/web-7d9c")).toBeUndefined();
    expect(parsePodLogPath("/api/v1/namespaces/default/pods")).toBeUndefined();
  });
});
