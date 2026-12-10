import axios from "axios";
import { auth } from "../firebase.init";

export const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

// Attach the Firebase login token to every request that goes to OUR backend only
axios.interceptors.request.use(async (config) => {
  const user = auth.currentUser;
  if (user && config.url?.startsWith(`${API_URL}/`)) {
    let { token, claims } = await user.getIdTokenResult();
    // refresh an old token if the email was verified after it was issued
    if (user.emailVerified && !claims.email_verified) token = await user.getIdToken(true);
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Images go through the backend, so the Cloudinary secret is never in the browser
export const uploadImage = async (file) => {
  const res = await axios.post(`${API_URL}/upload`, file, {
    headers: { "Content-Type": file.type || "application/octet-stream" },
  });
  return res.data.url;
};