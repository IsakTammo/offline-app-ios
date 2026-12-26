//  The only file here that Xcode compiles: it takes in the others.
//  How mlkem-native is built: ML-KEM-768 only, plain C, all names local, no
//  random numbers of its own.
#define MLK_CONFIG_PARAMETER_SET 768
#define MLK_CONFIG_NAMESPACE_PREFIX offline_inner
#define MLK_CONFIG_NO_RANDOMIZED_API
#define MLK_CONFIG_NO_SUPERCOP
#define MLK_CONFIG_INTERNAL_API_QUALIFIER static
#define MLK_CONFIG_EXTERNAL_API_QUALIFIER static
#define MLK_CONFIG_FILE <stdint.h> // everything it wants to know is said above
#include "mlkem_native.c"
#include "mlkem_native.h"
#include "offline_mlkem.h"

int offline_mlkem_keypair(uint8_t *pub, uint8_t *priv, const uint8_t *seed64)
{
  return offline_inner_keypair_derand(pub, priv, seed64);
}

int offline_mlkem_encapsulate(uint8_t *ct, uint8_t *secret32, const uint8_t *pub, const uint8_t *random32)
{
  return offline_inner_enc_derand(ct, secret32, pub, random32);
}

int offline_mlkem_decapsulate(uint8_t *secret32, const uint8_t *ct, const uint8_t *priv)
{
  return offline_inner_dec(secret32, ct, priv);
}
