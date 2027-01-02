// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a workload is started with, as the bundle that is drafted of it declares
// it (ADR-0074 §7, amendment of 2027-01-01).
//
// A bundle's args and an env row's value are one text for every environment, and
// the address of what it calls is another in each. So where a text of the inputs
// has the address of a drafted workload, of a database Cloud SQL runs or of a
// service on Cloud Run that none of them is, the draft has the connection to it
// there (`${CLOISTER_CONNECTION_ADDR_db}`, ADR-0078 §5), and each placement
// writes its own address in. An address that no connection gives stays the text
// it is, which is right in one environment, and the draft says so.

import { connectionToken } from "../cluster/connections.mjs";
import { addressesIn, clusterService, tokenForm } from "../cluster/manifest-addresses.mjs";
import { cloudRunCalled } from "./cloud-run.mjs";
import { instanceCalled } from "./cloud-sql.mjs";

/** "a", "a and b", "a, b, and c". */
const LIST = new Intl.ListFormat("en");

/**
 * The texts of one workload, which is drafted from the placement `env`.
 *
 * `run` is what it is started with, and knows what an address reaches
 * (`reaches`, `isOwn`, `cloudRunAt`, `instanceAt`, `instancesIn`). `called` gives the bundle
 * that a workload is drafted as, by its name, and `connectionTo` the connection
 * drafted to one: `{name, appProtocol, port}`, where `port` is the number it is
 * dialled at in `env`, or undefined where none is drafted. `connectionToInstance`
 * gives the one to a database Cloud SQL runs, and `connectionToService` the one to
 * a service on Cloud Run that no workload of the inputs is.
 */
export function draftedTexts({ run, env, called, connectionTo, connectionToInstance, connectionToService }) {
  /** What stands for `address`, which is `whose`, by the connection to it: as `standsFor`. */
  const byConnection = (address, whose, connection) => {
    if (connection === undefined) return { stays: `the address of ${whose}, which it has no drafted connection to` };
    const form = tokenForm(address, connection.appProtocol);
    if (form === "ADDR" && address.port !== connection.port) {
      return { stays: `the address of ${whose} at port ${address.port}, and connection "${connection.name}" is dialled at ${connection.port}` };
    }
    const { scheme, port, at, end } = address;
    return { form, connection: connection.name, scheme, port, at: form === "URL" ? at - `${scheme}://`.length : at, end };
  };

  /**
   * What stands for `address`, one of a text's (`addressesIn`), in a
   * declaration: a token of a connection, with the piece of the text it stands
   * for; or `{stays}`, why it is left as it is; or null where it is the address
   * of nothing that the inputs, or the address itself, say what it is.
   */
  const standsFor = (address) => {
    const instance = run.instanceAt(address.host);
    if (instance !== null) return byConnection(address, instanceCalled(instance), connectionToInstance(instance));
    const to = run.reaches(`http://${address.host}`);
    if (to === null) {
      if (run.isOwn(address.host)) return { stays: "its own address, which no connection gives" };
      const named = clusterService(address.host);
      if (named !== null) return { stays: `an address of Service "${named.service}" in namespace "${named.namespace}", and these inputs do not show which workload answers there` };
      const service = run.cloudRunAt(`http://${address.host}`);
      return service && byConnection(address, cloudRunCalled(service), connectionToService(service));
    }
    const bundle = `"${called(to)}"`;
    // Not every platform's workload answers to its name with the root's dot.
    if (run.reaches(`http://${address.written}`) !== to) return { stays: `the name of ${bundle} with a dot at its end, which is not known to reach it` };
    return byConnection(address, bundle, connectionTo(to));
  };

  /**
   * The same of a database `text` names otherwise (`instancesIn`). Its socket's
   * directory is what a client is given as a host. Nothing stands for the
   * socket in it, by its own name there, nor for the database's connection name.
   */
  const databaseStandsFor = (text, { instance, at, end, socket }) => {
    const whose = instanceCalled(instance);
    if (!socket) return { stays: `the connection name of ${whose}, which is no address` };
    if (text[end] === "/") return { stays: `the path of a socket of ${whose}, which is no host` };
    return byConnection({ scheme: null, isUrl: false, portStated: false, port: null, at, end }, whose, connectionToInstance(instance));
  };

  /** `text` as a bundle declares it, the tokens in that, and why each address that stays does. */
  const read = (text) => {
    const found = [...run.instancesIn(text).map((named) => databaseStandsFor(text, named)), ...addressesIn(text).flatMap((address) => standsFor(address) ?? [])];
    const tokens = found.filter(({ stays }) => stays === undefined).sort((a, b) => a.at - b.at);
    let value = "";
    let from = 0;
    for (const { form, connection, at, end } of tokens) {
      value += text.slice(from, at) + connectionToken(form, connection);
      from = end;
    }
    return { value: value + text.slice(from), tokens, stays: found.flatMap(({ stays }) => stays ?? []) };
  };

  // What there is to say of the addresses, and in which texts each is.
  const told = new Map();
  let named = false;
  return {
    read,
    /** `text` as the bundle declares it. `where` is where the workload is given it. */
    declared(text, where) {
      const { value, tokens, stays } = read(text);
      const tell = (what) => told.set(what, (told.get(what) ?? new Set()).add(where));
      for (const { connection, scheme, port } of tokens.filter(({ form }) => form === "HOST")) {
        tell(port === null
          ? `the host of "${connection}" and no port. Where the program is given the port apart, write ${connectionToken("PORT", connection)} there, since each environment has its own`
          : `the host of "${connection}" after ${scheme}://, which says port ${port} in every environment. Where another port answers, write ${connectionToken("ADDR", connection)} in place of the host`);
      }
      for (const why of stays) tell(`${why}. It stays as "${env}" has it, in every environment`);
      named ||= tokens.length > 0;
      return value;
    },
    /** Whether a text that was declared names a connection. */
    named: () => named,
    /** What its operator is to read of them. */
    notes: () => [...told].map(([what, places]) => `in ${LIST.format(places)} is ${what}`),
  };
}
