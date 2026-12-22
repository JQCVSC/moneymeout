import React, { createContext, useState, useRef, ReactNode, useCallback, useEffect } from 'react';
import { User, CreatorProfile } from '../types';
import { 
    onAuthStateChanged,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    signOut,
    updateProfile,
    GoogleAuthProvider,
    signInWithPopup,
    sendPasswordResetEmail,
    type User as FirebaseUser
} from "firebase/auth";
import { doc, getDoc, setDoc, getDocFromServer } from "firebase/firestore";
import { auth, db } from '../firebase';

const googleProvider = new GoogleAuthProvider();

function createYouTubeGoogleProvider() {
  const provider = new GoogleAuthProvider();
  provider.addScope('https://www.googleapis.com/auth/youtube.readonly');
  provider.setCustomParameters({ prompt: 'select_account' });
  return provider;
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    // Non-blocking connection test; ignore initial connection sync errors gracefully
  }
}
testConnection();

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Firestore Error [${operationType} on ${path}]:`, message, error);
  throw new Error(message);
}

interface AuthContextType {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: User | null;
  login: (email: string, pass: string) => Promise<{success: boolean, error?: string, code?: string}>;
  logout: () => Promise<void>;
  signup: (name: string, email: string, pass: string) => Promise<{success: boolean, error?: string}>;
  signInWithGoogle: () => Promise<{success: boolean, error?: string}>;
  connectYouTubeWithGoogle: () => Promise<{
    success: boolean;
    channels?: CreatorProfile[];
    googleAccessToken?: string;
    error?: string;
  }>;
  claimVerifiedChannel: (
    channelId: string,
    googleAccessToken: string
  ) => Promise<{ success: boolean; creator?: CreatorProfile; error?: string }>;
  sendPasswordReset: (email: string) => Promise<{success: boolean, error?: string}>;
  updateClaimedCreator: (updates: Partial<CreatorProfile>) => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);

interface AuthProviderProps {
  children: ReactNode;
}

export const AuthProvider: React.FC<AuthProviderProps> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const isAuthActionInProgressRef = useRef(false);

  const fetchUserDocument = async (firebaseUser: FirebaseUser): Promise<User | null> => {
      const path = `users/${firebaseUser.uid}`;
      try {
          const userRef = doc(db, 'users', firebaseUser.uid);
          let userSnap = await getDoc(userRef);
          
          // If document doesn't exist yet, retry once after 600ms (in case of replication lag or in-flight creation)
          if (!userSnap.exists()) {
              await new Promise(resolve => setTimeout(resolve, 600));
              userSnap = await getDoc(userRef);
          }

          if (userSnap.exists()) {
            return userSnap.data() as User;
          } else {
            // Auto-heal: If user is authenticated in Firebase Auth but has no document in Firestore,
            // construct and create the baseline user document so they aren't permanently locked out.
            const userEmail = (firebaseUser.email || '').trim();
            const fallbackName = firebaseUser.displayName || (userEmail ? userEmail.split('@')[0] : 'User');
            const baseUser: User = {
                uid: firebaseUser.uid,
                email: userEmail,
                name: fallbackName.slice(0, 100),
            };
            try {
                await setDoc(userRef, baseUser);
                console.log("Auto-created baseline user document for uid:", firebaseUser.uid);
                return baseUser;
            } catch (createErr) {
                console.warn("Could not auto-create user document:", createErr);
                return null;
            }
          }
      } catch (error) {
          console.error("fetchUserDocument error on path", path, error);
          return null;
      }
  };

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser: FirebaseUser | null) => {
        // If an explicit sign-in / sign-up action is actively processing, skip this listener pass
        // to prevent premature nullification or race condition overwrites.
        if (isAuthActionInProgressRef.current) {
            return;
        }

        setIsLoading(true);
        if (firebaseUser) {
            const userDoc = await fetchUserDocument(firebaseUser);
            if (!isAuthActionInProgressRef.current) {
                setUser(userDoc);
            }
        } else {
            if (!isAuthActionInProgressRef.current) {
                setUser(null);
            }
        }
        if (!isAuthActionInProgressRef.current) {
            setIsLoading(false);
        }
    });

    return () => unsubscribe();
  }, []);

  const login = async (email: string, pass: string): Promise<{success: boolean, error?: string, code?: string}> => {
    isAuthActionInProgressRef.current = true;
    setIsLoading(true);
    try {
        const userCredential = await signInWithEmailAndPassword(auth, email, pass);
        // Explicitly fetch user doc after login to prevent race condition
        const userDoc = await fetchUserDocument(userCredential.user);
        if (userDoc) {
            setUser(userDoc);
            setIsLoading(false);
            return { success: true };
        } else {
            throw new Error("User profile not found. Please contact support.");
        }
    } catch (error: any) {
        setIsLoading(false);
        return { success: false, error: error.message, code: error.code };
    } finally {
        isAuthActionInProgressRef.current = false;
    }
  };
  
  const signup = async (name: string, email: string, pass: string): Promise<{success: boolean, error?: string}> => {
    isAuthActionInProgressRef.current = true;
    setIsLoading(true);
    try {
        const userCredential = await createUserWithEmailAndPassword(auth, email, pass);
        const firebaseUser = userCredential.user;
        if (firebaseUser) {
            await updateProfile(firebaseUser, { displayName: name });
            
            const sanitizedName = (name || 'User').trim().slice(0, 100);
            const userEmail = (firebaseUser.email || email || '').trim();
            const newUser: User = {
                uid: firebaseUser.uid,
                email: userEmail,
                name: sanitizedName,
            };

            const path = `users/${firebaseUser.uid}`;
            try {
                await setDoc(doc(db, 'users', firebaseUser.uid), newUser);
            } catch (error) {
                handleFirestoreError(error, OperationType.WRITE, path);
            }

            setUser(newUser);
        }
        setIsLoading(false);
        return { success: true };
    } catch (error: any) {
        setIsLoading(false);
        return { success: false, error: error.message };
    } finally {
        isAuthActionInProgressRef.current = false;
    }
  };

  const signInWithGoogle = async (): Promise<{success: boolean, error?: string}> => {
    isAuthActionInProgressRef.current = true;
    setIsLoading(true);
    try {
        const result = await signInWithPopup(auth, googleProvider);
        const firebaseUser = result.user;
        const userRef = doc(db, "users", firebaseUser.uid);
        const path = `users/${firebaseUser.uid}`;
        
        let docSnap;
        try {
            docSnap = await getDoc(userRef);
        } catch (error) {
            handleFirestoreError(error, OperationType.GET, path);
        }
        
        let finalUser: User;
        const userEmail = (firebaseUser.email || '').trim();
        const rawName = firebaseUser.displayName || (userEmail ? userEmail.split('@')[0] : 'User');
        const userName = rawName.trim().slice(0, 100);

        if (!docSnap?.exists()) {
            finalUser = {
                uid: firebaseUser.uid,
                name: userName,
                email: userEmail,
            };
            try {
                await setDoc(userRef, finalUser);
            } catch (error) {
                handleFirestoreError(error, OperationType.WRITE, path);
            }
        } else {
            finalUser = docSnap.data() as User;
        }
        setUser(finalUser);
        setIsLoading(false);
        return { success: true };
    } catch (error: any) {
        setIsLoading(false);
        console.error("signInWithGoogle error:", error);
        return { success: false, error: error.message || "Google sign-in failed. Please try again." };
    } finally {
        isAuthActionInProgressRef.current = false;
    }
  };

  const connectYouTubeWithGoogle = async (): Promise<{
    success: boolean;
    channels?: CreatorProfile[];
    googleAccessToken?: string;
    error?: string;
  }> => {
    isAuthActionInProgressRef.current = true;
    setIsLoading(true);
    try {
        const ytProvider = createYouTubeGoogleProvider();
        const result = await signInWithPopup(auth, ytProvider);
        const firebaseUser = result.user;
        const credential = GoogleAuthProvider.credentialFromResult(result);
        const googleAccessToken = credential?.accessToken;

        if (!googleAccessToken) {
            setIsLoading(false);
            return {
                success: false,
                error: "Google did not return a YouTube access token. Please allow YouTube access and try again.",
            };
        }

        const userDoc = await fetchUserDocument(firebaseUser);
        if (userDoc) {
            setUser(userDoc);
        }

        const idToken = await firebaseUser.getIdToken();
        const response = await fetch('/api/youtube/my-channels', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({ googleAccessToken }),
        });

        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
            throw new Error("Could not reach verification server. Please try again.");
        }
        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error || "Failed to verify owned YouTube channels.");
        }

        setIsLoading(false);
        return {
            success: true,
            channels: Array.isArray(data.channels) ? data.channels : [],
            googleAccessToken,
        };
    } catch (error: any) {
        setIsLoading(false);
        console.error("connectYouTubeWithGoogle error:", error);
        return {
            success: false,
            error: error?.message || "YouTube channel verification failed. Please try again.",
        };
    } finally {
        isAuthActionInProgressRef.current = false;
    }
  };

  const claimVerifiedChannel = async (
    channelId: string,
    googleAccessToken: string
  ): Promise<{ success: boolean; creator?: CreatorProfile; error?: string }> => {
    try {
        const firebaseUser = auth.currentUser;
        if (!firebaseUser) {
            return { success: false, error: "Please sign in with Google first." };
        }
        const idToken = await firebaseUser.getIdToken();
        const response = await fetch('/api/creators/claim', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({ channelId, googleAccessToken }),
        });

        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
            throw new Error("Could not reach channel claim service. Please try again.");
        }
        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error || "Failed to claim verified YouTube channel.");
        }

        const claimedCreator: CreatorProfile = data.creator;
        setUser((currentUser) => {
            if (!currentUser) {
                return {
                    uid: firebaseUser.uid,
                    name: firebaseUser.displayName || claimedCreator.name,
                    email: firebaseUser.email || '',
                    claimedCreator,
                };
            }
            return {
                ...currentUser,
                claimedCreator,
            };
        });

        return { success: true, creator: claimedCreator };
    } catch (error: any) {
        console.error("claimVerifiedChannel error:", error);
        return { success: false, error: error?.message || "Failed to claim YouTube channel." };
    }
  };
  
  const sendPasswordReset = async (email: string): Promise<{success: boolean, error?: string}> => {
      try {
          await sendPasswordResetEmail(auth, email);
          return { success: true };
      } catch (error: any) {
          return { success: false, error: error.message };
      }
  };

  const logout = async () => {
    await signOut(auth);
    setUser(null);
  };
  
  const updateClaimedCreator = useCallback(async (updates: Partial<CreatorProfile>) => {
      if (!user || !user.claimedCreator) return;

      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) throw new Error("Authentication required. Please sign in again.");

      const payload: Record<string, any> = {};
      if (updates.description !== undefined) payload.description = updates.description;
      if (updates.goalTitle !== undefined) payload.goalTitle = updates.goalTitle;
      if (updates.goalAmount !== undefined) payload.goalAmount = updates.goalAmount;

      if (Object.keys(payload).length === 0) return;

      const response = await fetch('/api/creators/me', {
          method: 'PATCH',
          headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify(payload),
      });

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
          throw new Error("Server error while updating creator profile.");
      }
      const data = await response.json();
      if (!response.ok) {
          throw new Error(data.error || "Failed to update creator profile.");
      }

      // Update local state safely
      setUser(currentUser => {
          if (!currentUser || !currentUser.claimedCreator) return null;
          return {
              ...currentUser,
              claimedCreator: {
                  ...currentUser.claimedCreator,
                  ...updates,
              },
          };
      });
  }, [user]);

  const value = {
    isAuthenticated: !!user,
    isLoading,
    user,
    login,
    logout,
    signup,
    signInWithGoogle,
    connectYouTubeWithGoogle,
    claimVerifiedChannel,
    sendPasswordReset,
    updateClaimedCreator
  };

  return React.createElement(AuthContext.Provider, { value }, children);
};