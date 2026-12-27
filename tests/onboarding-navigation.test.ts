import {describe,it,expect} from "vitest";
import {onboardingNavigationPath} from "../src/components/onboarding-submit-form";

describe("onboarding explicit local result navigation",()=>{
 it.each(["/","/login","/onboarding","/onboarding?saved=company","/onboarding?reading=ready","/onboarding?commercial=ready","/onboarding?saved=verified-outreach-authorized","/onboarding?error=Review%20your%20terms","/onboarding?incomplete=1"])("accepts only expected local setup result %s",path=>expect(onboardingNavigationPath(path)).toBe(path));
 it.each([undefined,null,{},"","https://example.com/","//example.com/","/\\example.com","/onboarding#company","/settings","/api/foo","/login?next=https://example.com","/onboarding?redirect=https://example.com","/onboarding?next=/settings","/?saved=company"])("rejects unsafe or unexpected navigation %s",path=>expect(onboardingNavigationPath(path)).toBeNull());
});
