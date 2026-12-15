#!/bin/sh
set -eu

SIM_USER="${SNMP_SIM_USER:-noc_sim_v3}"
SIM_AUTH="${SNMP_SIM_AUTH:-NocSimV3AuthKey2026!}"
SIM_PRIV="${SNMP_SIM_PRIV:-NocSimV3PrivKey2026!}"
SIM_PORT="${SNMP_SIM_INTERNAL_PORT:-1161}"
SIM_SYSNAME="${SNMP_SIM_SYSNAME:-sim-core-rtr-01}"
SIM_PEER_SYSNAME="${SNMP_SIM_PEER_SYSNAME:-sim-peer-sw-01}"

mkdir -p /tmp/net-snmp
export SNMP_PERSISTENT_DIR=/tmp/net-snmp

cat > /tmp/net-snmp/snmpd.conf <<EOF
createUser ${SIM_USER} SHA-256 "${SIM_AUTH}" AES "${SIM_PRIV}"
EOF

# Strict SNMPv3 authPriv only (no rocommunity / no v1 / no v2c per R-SEC-09)
cat > /tmp/snmpd.conf <<EOF
agentAddress udp:0.0.0.0:${SIM_PORT}
rouser ${SIM_USER} priv
sysName ${SIM_SYSNAME}
sysLocation Rack-SIM-01
sysContact noc-sim@noc.internal
sysServices 78

# Synthetic LLDP-MIB entries for R-TEST-04 container topology discovery
override 1.0.8802.1.1.2.1.3.7.1.3.1 octet_str "eth0"
override 1.0.8802.1.1.2.1.4.1.1.5.0.1.1 octet_str "00:1A:2B:99:88:77"
override 1.0.8802.1.1.2.1.4.1.1.7.0.1.1 octet_str "Gi0/1"
override 1.0.8802.1.1.2.1.4.1.1.9.0.1.1 octet_str "${SIM_PEER_SYSNAME}"
EOF

exec /usr/sbin/snmpd -f -Lo -C -c /tmp/snmpd.conf,/tmp/net-snmp/snmpd.conf
