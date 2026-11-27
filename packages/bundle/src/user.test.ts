import { describe, expect, it } from "vitest";
import { planUser } from "./user.ts";

const passwd = "root:x:0:0:root:/root:/bin/bash\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin\nnode:x:1000:1000::/home/node:/bin/sh\n";
const group = "root:x:0:\nnode:x:1000:\nusers:x:100:\n";

describe("planUser", () => {
  it("uses an existing entry as is", () => {
    expect(planUser("node", passwd, group, "/bin/sh")).toEqual({ user: { name: "node", uid: 1000, gid: 1000, home: "/home/node", shell: "/bin/sh" } });
  });

  it("picks the first free id from 1000 and appends passwd and group lines", () => {
    expect(planUser("dev", passwd, group, "/bin/bash")).toEqual({
      user: { name: "dev", uid: 1001, gid: 1001, home: "/home/dev", shell: "/bin/bash" },
      passwdLine: "dev:x:1001:1001::/home/dev:/bin/bash",
      groupLine: "dev:x:1001:",
    });
  });

  it("reuses a same-named group", () => {
    const plan = planUser("dev", passwd, `${group}dev:x:2000:\n`, "/bin/sh");
    expect(plan.user.gid).toBe(2000);
    expect(plan.groupLine).toBeUndefined();
  });

  it("refuses names that would corrupt /etc/passwd", () => {
    expect(() => planUser("a:b", passwd, group, "/bin/sh")).toThrow(/not a valid user name/);
  });
});
