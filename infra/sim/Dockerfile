# SNMPv3 + LLDP-MIB simulator container for Compose `test` profile (T-119, R-TEST-04, R-SEC-09, R-SEC-23)
FROM node:22-alpine

RUN apk upgrade --no-cache \
  && apk add --no-cache net-snmp net-snmp-tools \
  && adduser -D -u 10001 -H snmpsim

COPY entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh && chmod 0755 /entrypoint.sh

USER 10001:10001
EXPOSE 1161/udp

HEALTHCHECK --interval=5s --timeout=3s --start-period=3s --retries=5 \
  CMD snmpget -v3 -l authPriv -u "${SNMP_SIM_USER:-noc_sim_v3}" -a SHA-256 -A "${SNMP_SIM_AUTH:-NocSimV3AuthKey2026!}" -x AES -X "${SNMP_SIM_PRIV:-NocSimV3PrivKey2026!}" 127.0.0.1:1161 1.3.6.1.2.1.1.5.0 >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/entrypoint.sh"]
