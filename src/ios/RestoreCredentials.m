/********* RestoreCredentials.m *******
 * Restore Credentials is an Android Credential Manager feature with no iOS equivalent.
 * On iOS, create and get fail with code UNSUPPORTED so the app falls back to its normal
 * sign-in. Clear and the sync-flag calls succeed as no-ops, so sign-out code can stay
 * cross-platform.
 */

#import <Cordova/CDV.h>

@interface RestoreCredentials : CDVPlugin
@end

@implementation RestoreCredentials

- (void)sendUnsupported:(CDVInvokedUrlCommand*)command
{
    NSDictionary* err = @{ @"code": @"UNSUPPORTED",
                           @"message": @"Restore Credentials is only available on Android." };
    CDVPluginResult* result = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsDictionary:err];
    [self.commandDelegate sendPluginResult:result callbackId:command.callbackId];
}

- (void)sendOK:(CDVInvokedUrlCommand*)command
{
    [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_OK]
                                callbackId:command.callbackId];
}

- (void)sendBool:(BOOL)value command:(CDVInvokedUrlCommand*)command
{
    [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsBool:value]
                                callbackId:command.callbackId];
}

- (void)isSupported:(CDVInvokedUrlCommand*)command               { [self sendBool:NO command:command]; }
- (void)createRestoreCredential:(CDVInvokedUrlCommand*)command   { [self sendUnsupported:command]; }
- (void)getRestoreCredential:(CDVInvokedUrlCommand*)command      { [self sendUnsupported:command]; }
- (void)clearRestoreCredential:(CDVInvokedUrlCommand*)command    { [self sendOK:command]; }
- (void)isRestoreCredentialSynced:(CDVInvokedUrlCommand*)command { [self sendBool:NO command:command]; }
- (void)setRestoreCredentialSynced:(CDVInvokedUrlCommand*)command { [self sendOK:command]; }
- (void)consumeBackgroundRestoreResult:(CDVInvokedUrlCommand*)command { [self sendOK:command]; }

@end
