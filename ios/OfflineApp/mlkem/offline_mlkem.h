//  offline_mlkem.h: ML-KEM-768 (FIPS 203) for VaultCore.swift
//
//  The work is done by mlkem-native (github.com/pq-code-package/mlkem-native,
//  release v2.1.0, commit 4d69d6b0358e678e3a694ea1bb8404a41770f68e), plain C,
//  unchanged, in this folder (scripts/check_mlkem.sh compares). iOS has ML-KEM of its own only from version 26.
#ifndef OFFLINE_MLKEM_H
#define OFFLINE_MLKEM_H
#include <stdint.h>

#define OFFLINE_MLKEM_PUB 1184
#define OFFLINE_MLKEM_PRIV 2400
#define OFFLINE_MLKEM_CT 1088

// 0 when it went well. The random bytes come from the caller.
int offline_mlkem_keypair(uint8_t *pub, uint8_t *priv, const uint8_t *seed64);
int offline_mlkem_encapsulate(uint8_t *ct, uint8_t *secret32, const uint8_t *pub, const uint8_t *random32);
int offline_mlkem_decapsulate(uint8_t *secret32, const uint8_t *ct, const uint8_t *priv);

#endif
